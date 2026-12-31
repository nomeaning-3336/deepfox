/* deepfox agent — downloads. What an agent downloads arrives quietly: no
 * panel, no "save as", no program that opens the file, nothing in the user's
 * list of downloads. Firefox's download history does get it. */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";
import { shouldSuppressPicker } from "resource://deepfox/Page.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Attach: "resource://deepfox/Attach.sys.mjs",
  DownloadCombinedList: "resource://gre/modules/DownloadList.sys.mjs",
  DownloadHistory: "resource://gre/modules/DownloadHistory.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  nsUnknownContentTypeDialog: "resource://gre/modules/HelperAppDlg.sys.mjs",
});

/** So many run at once for one agent; the others wait for their turn. */
const PARALLEL = 4;
/** In Firefox's own set, the user's downloads would count as unfinished until the agents' are done. */
const batch = new Set();
let jobs = []; // {id, client, download, state, error, over, told}
let nextId = 1;

const unfinished = job => job.state === "queued" || job.state === "downloading";
const shorten = url => (url.length > 300 ? url.slice(0, 300) + "..." : url);

function addJob(client, download) {
  const job = { id: nextId++, client, download, state: "queued" };
  job.over = new Promise(resolve => (job.finish = resolve));
  jobs.push(job);
  return job;
}

function reason(job, e) {
  const { error } = job.download;
  if (job.status) {
    return `the server answered ${job.status}`;
  }
  if (error?.becauseBlocked || error?.becauseBlockedByReputationCheck) {
    return `Firefox blocked the file (${error.reputationCheckVerdict || "policy"})`;
  }
  return e.message || Core.resultName(e.result);
}

/** Start a download, or follow one that a page has started. */
async function run(job) {
  const { download } = job;
  job.state = "downloading";
  download._batch?.delete(download);
  download._batch = batch.add(download);
  try {
    await download.start();
    job.state = "done";
  } catch (e) {
    job.error = download.canceled && !job.status ? undefined : reason(job, e);
    // Leave no empty or partial file that could pass for the real one.
    await download.finalize(true).catch(() => {});
    job.state = job.error ? "failed" : "canceled";
  }
  // Firefox does this for the downloads in its list.
  download.endTime = Date.now();
  lazy.DownloadHistory.updateMetaData(download).catch(() => {});
  job.finish();
  pump(job.client);
}

function pump(client) {
  const mine = jobs.filter(job => job.client === client);
  let free = PARALLEL - mine.filter(job => job.state === "downloading").length;
  for (const job of mine) {
    if (job.state === "queued" && free-- > 0) {
      run(job);
    }
  }
}

function describe(d, job) {
  const info = {
    id: job?.id,
    url: shorten(d.source.url),
    path: d.target.path,
    state: job?.state ?? (d.succeeded ? "done" : d.error ? "failed" : d.canceled ? "canceled" : d.stopped ? "stopped" : "downloading"),
    bytes: d.currentBytes,
  };
  if (d.hasProgress && !d.succeeded) {
    info.totalBytes = d.totalBytes;
    info.percent = d.progress;
  }
  const error = job ? job.error : d.error?.message;
  if (error) {
    info.error = error;
  }
  if (d.startTime) {
    info.started = d.startTime.toISOString();
  }
  return info;
}

/** Wait for jobs, at most `timeout` ms, and describe them. */
async function outcome(list, timeout) {
  await Promise.race([Promise.all(list.map(job => job.over)), Core.sleep(timeout)]);
  return list.map(job => {
    job.told = !unfinished(job);
    return describe(job.download, job);
  });
}

async function create({ url, path }, client) {
  await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
  let job;
  const allowHttpStatus = (_, status) => {
    // Else the error page is saved under the name of the file.
    if (status >= 400) {
      job.status = status;
    }
    return status < 400;
  };
  const download = await lazy.Downloads.createDownload({
    source: { url, allowHttpStatus },
    target: { path, partFilePath: path + ".part" },
  });
  download.tryToKeepPartialData = true; // needed for the .part file
  job = addJob(client, download);
  return job;
}

export const methods = {
  async "browser.downloads"({ op = "list", url, path, files, id, limit = 30, wait = !files, timeout = 120000 } = {}) {
    const { client } = Core;
    const mine = jobs.filter(job => job.client === client && (id === undefined || job.id === Number(id)));
    if (id !== undefined && !mine.length) {
      throw new DeepfoxError(`you have no download ${id}`);
    }
    switch (op) {
      case "start": {
        const wanted = files ?? [{ url, path }];
        if (!wanted.length || !wanted.every(f => f.url && f.path && PathUtils.isAbsolute(f.path))) {
          throw new DeepfoxError("start needs url and path (absolute destination file), or files: [{url, path}, ...]");
        }
        if (new Set(wanted.map(f => f.path.toLowerCase())).size < wanted.length) {
          throw new DeepfoxError("two files have the same path");
        }
        const started = await Promise.all(wanted.map(f => create(f, client)));
        pump(client);
        const result = await outcome(started, wait ? timeout : 0);
        if (files) {
          return result;
        }
        if (result[0].state === "failed") {
          throw new DeepfoxError(`download failed: ${result[0].error}`);
        }
        return result[0];
      }
      case "wait":
        return outcome(id === undefined ? mine.filter(job => !job.told) : mine, timeout);
      case "cancel": {
        const stopped = mine.filter(unfinished);
        for (const job of stopped) {
          if (job.state === "queued") {
            job.state = "canceled";
            job.finish();
          } else {
            job.download.finalize(true);
          }
        }
        return outcome(stopped, 10000);
      }
      case "list": {
        // Firefox's own list: what the user downloaded.
        const others = await (await lazy.Downloads.getList(lazy.Downloads.ALL)).getAll();
        return [...mine.map(job => describe(job.download, job)), ...others.map(d => describe(d))]
          .sort((a, b) => (b.started ?? "~").localeCompare(a.started ?? "~"))
          .slice(0, limit);
      }
      case "clear":
        jobs = jobs.filter(job => job.client !== client || unfinished(job));
        if (!Core.attached) {
          await (await lazy.Downloads.getList(lazy.Downloads.ALL)).removeFinished();
        }
        return { cleared: true };
    }
    throw new DeepfoxError(`unknown downloads op ${op}`);
  },
};

// ---------------------------------------------- downloads started by a page
/** {client} if an agent's page is behind a download, null if the user is. */
function ownerOf(contextId) {
  if (!Core.attached) {
    return shouldSuppressPicker() ? { client: null } : null;
  }
  const tab = contextId ? Core.tabForBrowsingContext(BrowsingContext.get(contextId)) : null;
  const client = Core.clientOf(tab);
  return client && (client.opened(tab) || lazy.Attach.causedBy(tab)) ? { client } : null;
}

const undo = [];
function patch(object, name, wrap) {
  const original = object[name];
  object[name] = wrap(original);
  undo.push(() => (object[name] = original));
}

export function start() {
  if (undo.length) {
    return;
  }
  const dialog = lazy.nsUnknownContentTypeDialog.prototype;
  // "What should Firefox do with this file?": save it.
  patch(dialog, "show", show => function (launcher, ...rest) {
    if (ownerOf(launcher.browsingContextId)) {
      launcher.promptForSaveDestination();
    } else {
      show.call(this, launcher, ...rest);
    }
  });
  // "Save as": the usual folder, under the usual name.
  patch(dialog, "promptForSaveToFileAsync", prompt => function (launcher, context, name, extension, force) {
    if (!ownerOf(launcher.browsingContextId)) {
      prompt.call(this, launcher, context, name, extension, force);
      return;
    }
    lazy.Downloads.getPreferredDownloadsDirectory()
      .then(dir => this.validateLeafName(new lazy.FileUtils.File(dir), name, extension))
      .then(file => launcher.saveDestinationAvailable(file), () => launcher.saveDestinationAvailable(null));
  });
  // Being in the list is what brings up the panel, the button and the taskbar.
  patch(lazy.DownloadCombinedList.prototype, "add", add => function (download) {
    const owner = ownerOf(download.source.browsingContextId);
    if (!owner) {
      return add.call(this, download);
    }
    download.launchWhenSucceeded = false;
    const job = addJob(owner.client, download);
    run(job);
    const data = { id: job.id, url: shorten(download.source.url), path: download.target.path };
    if (owner.client) {
      owner.client.conn.send({ event: "download", data });
    } else {
      Core.emit("download", data);
    }
    return Promise.resolve();
  });
}

export function stop() {
  for (const restore of undo.splice(0)) {
    restore();
  }
}

/** An agent left: what it is still downloading goes on in the user's list. */
export function reset(client) {
  const left = jobs.filter(job => job.client === client && unfinished(job));
  jobs = jobs.filter(job => job.client !== client);
  for (const job of left) {
    const { download } = job;
    if (Services.startup.shuttingDown) {
      download.finalize(true);
      continue;
    }
    if (job.state === "queued") {
      run(job);
    }
    download.newDownloadNotified = true; // no panel for it
    lazy.Downloads.getList(lazy.Downloads.ALL).then(list => list.add(download)).catch(e => dump(`deepfox: could not hand over a download: ${e}\n`));
  }
}

export function init() {
  if (!Core.attached) {
    start();
  }
}
