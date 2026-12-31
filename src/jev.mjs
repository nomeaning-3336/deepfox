// Reading on the agent's behalf. A page, a response or a log is cut into units
// (a table row, a paragraph, a field with its label), a decision model (Jev)
// judges for each whether it answers a question, and the agent gets those
// units, word for word, instead of everything.
import { UserError } from "./util.mjs";
import { system1Config, askSystemOne } from "./system1.mjs";

const SHARD_CHARS = 40000; // per request; requests run side by side
const SHARD_QUESTIONS = 200;
const MAX_CHARS = 1500000; // of one page that are looked at
const HEDGE_MS = 1500; // a request slower than this gets a second try beside it
const YES = 0.5;
const MAYBE = 0.2; // questions the page does not answer stay well below

// ------------------------------------------------------------------ units
/**
 * Units of a page from what page.outline returned: { text (for the agent, with
 * refs), model (for Jev), path (headings above), head (table header), items }.
 */
export function pageUnits({ parts }) {
  const units = [];
  const byFrame = new Map(parts.map(p => [p.frame, p]));
  const read = (part, above) => {
    const breaks = new Set(part.breaks);
    const headings = [];
    const rows = [];
    for (const [from, to, head] of part.units) {
      const items = part.items.slice(from, to);
      const path = [...above, ...headings.filter(Boolean).slice(-2)].join(" › ");
      const links = items.filter(i => i.k === "link").length;
      let text = "";
      let model = "";
      items.forEach((item, i) => {
        const gap = i && breaks.has(from + i) ? " | " : "";
        text += gap + shown(item, links < 3);
        model += gap + masked(typeof item === "string" ? item : described(item));
        // A heading inside a card says nothing about what comes after it.
        const level = i === 0 && /^heading\((\d)\)$/.exec(item.k ?? "")?.[1];
        if (level) {
          headings.length = Number(level);
          headings[level - 1] = item.n;
        }
      });
      const unit = { text: text.trim(), model: model.trim(), path, head: head === null || head === undefined ? null : rows[head], items };
      rows.push(unit);
      if (unit.model) {
        units.push(unit);
      }
      for (const { f } of items) {
        if (byFrame.has(f)) {
          read(byFrame.get(f), [...above, "frame"]);
        }
      }
    }
  };
  if (parts.length) {
    read(parts[0], []);
  }
  return units;
}

/** An item as the agent sees it: words first, then the ref to act on it. */
export function shown(item, withAddress) {
  if (typeof item === "string") {
    return item;
  }
  const ref = item.r ? `[${item.r}]` : "";
  if (item.k.startsWith("heading")) {
    return `${"#".repeat(Number(item.k[8]))} ${item.n ?? ""}`;
  }
  if (item.k === "link") {
    const href = withAddress ? /href="([^"]*)"/.exec(item.a ?? "")?.[1] : null;
    return `${item.n ?? "link"}${ref}${href && !href.startsWith("#") ? ` (${href})` : ""}`;
  }
  return `${item.k}${item.n ? ` ${JSON.stringify(item.n)}` : ""}${ref}${item.a ? ` ${item.a}` : ""}`;
}

/** An item as Jev sees it: [in brackets] what can be clicked or filled in. */
export function described(item) {
  if (item.k.startsWith("heading")) {
    return `# ${item.n ?? ""}`;
  }
  const state = (item.a ?? "").replace(/(^| )(href|options|src)=("[^"]*"|\[.*?\])/g, "").trim();
  if (item.k === "link") {
    // The address only helps where the words do not.
    const href = (item.n?.length ?? 0) < 3 ? /href="([^"?#]*)/.exec(item.a ?? "")?.[1] : null;
    return `[${item.n ?? "link"}${href ? ` ${href}` : ""}${state ? ` ${state}` : ""}]`;
  }
  return `[${item.k}${item.n ? ` ${item.n}` : ""}${state ? ` ${state}` : ""}${item.o ? ` choices: ${item.o.slice(0, 12).join(", ")}` : ""}]`;
}

/** Units of any other text: JSON element by element, else line by line. */
export function textUnits(text, size = 400) {
  const units = [];
  let lines = [];
  let length = 0;
  const put = () => {
    if (lines.length) {
      const joined = lines.join("\n");
      units.push({ text: joined, model: masked(joined), path: "", head: null });
    }
    lines = [];
    length = 0;
  };
  for (const line of jsonLines(text, size) ?? text.split(/\r?\n/)) {
    for (let at = 0; at === 0 || at < line.length; at += size * 2) {
      const piece = line.slice(at, at + size * 2);
      if (length + piece.length > size) {
        put();
      }
      if (piece.trim()) {
        lines.push(piece);
        length += piece.length;
      }
    }
  }
  put();
  return units;
}

/** JSON as one `path: value` line per element that is small enough to read. */
function jsonLines(text, size) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") {
    return null;
  }
  const out = [];
  const walk = (v, path) => {
    const s = JSON.stringify(v);
    if (typeof v === "string" && v.length > size) {
      // Often a document of its own, such as the body of a response.
      const inner = jsonLines(v, size);
      if (inner) {
        out.push(...inner.map(line => `${path} > ${line}`));
      } else {
        v.split(/\r?\n/).forEach((line, i) => out.push(i ? line : `${path}: ${line}`));
      }
    } else if (v === null || typeof v !== "object" || s.length <= size) {
      out.push(`${path || "(all)"}: ${s}`);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else {
      for (const [k, x] of Object.entries(v)) {
        walk(x, path ? `${path}.${k}` : k);
      }
    }
  };
  walk(value, "");
  return out;
}

// ---------------------------------------------------------------- privacy
const SECRETS = [
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "(token)"], // JSON web tokens
  [/\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key)(["']?\s*[:=]\s*["']?)[^\n"']{6,}/gi, "$1$2(secret)"],
  [/\b(password|passwd|secret|client_secret|api_?key|access_token|refresh_token|id_token|session_?id|csrf\w*)(["']?\s*[:=]\s*["']?)[^\s"'&,}]{4,}/gi, "$1$2(secret)"],
  [/\bbearer\s+[\w.~+/-]{12,}=*/gi, "bearer (token)"],
  [/\b[A-Za-z0-9+/_-]{48,}={0,2}/g, m => (/\d/.test(m) && /[a-z]/i.test(m) ? "(long code)" : m)],
  [/\b\d(?:[ -]?\d){12,18}\b/g, m => (luhn(m) ? `(card ending ${m.replace(/\D/g, "").slice(-4)})` : m)],
];

function luhn(s) {
  let sum = 0;
  [...s.replace(/\D/g, "")].reverse().forEach((d, i) => {
    const n = d * (i % 2 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  });
  return sum % 10 === 0;
}

/**
 * What leaves this machine. Units are returned to the agent as they are; only
 * the model's copy goes without credentials and card numbers.
 */
export function masked(text) {
  let out = text;
  for (const [what, by] of SECRETS) {
    out = out.replace(what, by);
  }
  return out;
}

// --------------------------------------------------------------- judging
const total = { calls: 0, inputTokens: 0, costUSD: 0 };
/** What Jev has cost since this server started. */
export const spent = () => ({ ...total, costUSD: Number(total.costUSD.toFixed(5)) });
const PRICE = 0.042 / 1e6; // USD per input token, for accounts billed elsewhere

/** One request, with a second one racing it when the first is slow. */
export async function decide(request, { config = system1Config(), timeoutMs = 20000, deadline } = {}) {
  const ask = () => askSystemOne(request, { config, timeoutMs, deadline });
  const first = ask();
  let timer;
  const slow = new Promise(resolve => (timer = setTimeout(resolve, HEDGE_MS, "slow")));
  let result = await Promise.race([first, slow]).finally(() => clearTimeout(timer));
  if (result === "slow") {
    result = await Promise.any([first, ask()]).catch(e => {
      throw e.errors?.[0] ?? e;
    });
  }
  total.calls++;
  total.inputTokens += result.usage.inputTokens;
  total.costUSD += result.usage.costUSD || result.usage.inputTokens * PRICE;
  return result;
}

/** For every question, how likely each unit is to answer it (or part of it). */
export async function judge(units, questions, { about = "page", ...options } = {}) {
  const config = options.config ?? system1Config();
  const answers = questions.map(() => new Array(units.length).fill(0));
  const names = questions.map((_, i) => (questions.length > 1 ? `question_${i + 1}` : "question"));
  const most = Math.max(1, Math.floor(SHARD_QUESTIONS / questions.length));
  const shards = [];
  let shard = null;
  let seen = 0;
  units.forEach((unit, i) => {
    if (seen > MAX_CHARS) {
      return;
    }
    seen += unit.model.length;
    if (!shard || shard.units.length >= most || shard.chars + unit.model.length > SHARD_CHARS) {
      shards.push((shard = { units: [], chars: 0 }));
    }
    shard.units.push(i);
    shard.chars += unit.model.length;
  });
  await Promise.all(
    shards.map(async part => {
      const first = units[part.units[0]];
      const context = [first.path, first.head?.model].filter(Boolean).join(" · ");
      const state = {
        ...Object.fromEntries(names.map((name, i) => [name, questions[i]])),
        ...(options.source ? { source: options.source } : {}),
        ...(context ? { context_of_first_part: context } : {}),
        [about]: Object.fromEntries(part.units.map(i => [`p${i}`, units[i].model])),
      };
      const asked = {};
      for (const i of part.units) {
        names.forEach((name, n) => {
          const which = questions.length > 1 ? `state.${name}` : "the question";
          asked[`${n}_${i}`] = { type: "noul", instructions: `Does ${about}.p${i} answer ${which}, or part of it?` };
        });
      }
      const result = await decide({ state, questions: asked }, { ...options, config });
      for (const i of part.units) {
        names.forEach((_, n) => (answers[n][i] = result.answers[`${n}_${i}`].noul));
      }
    })
  );
  return { answers, complete: seen <= MAX_CHARS };
}

/** The units to show for one question, in reading order. */
export function pick(units, scores, maxChars) {
  const ranked = scores.map((p, i) => [p, i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const best = ranked[0]?.[0] ?? 0;
  const good = best >= YES ? ranked.filter(([p]) => p >= YES) : best >= MAYBE ? ranked.slice(0, 2) : [];
  const chosen = [];
  let chars = 0;
  for (const [, i] of good) {
    const { length } = units[i].text;
    if (chosen.length && chars + length > maxChars) {
      break;
    }
    chosen.push(i);
    chars += length;
  }
  return { best, sure: best >= YES, chosen: chosen.sort((a, b) => a - b), more: good.length - chosen.length };
}

function render(units, { best, sure, chosen, more }, maxChars) {
  if (!chosen.length) {
    return `Nothing here answers that (${Math.round(best * 100)} % at best).`;
  }
  const lines = sure ? [] : ["Not sure; the closest parts:"];
  let path = null;
  let head = null;
  for (const i of chosen) {
    const unit = units[i];
    if (unit.path !== path) {
      ({ path } = unit);
      if (path) {
        lines.push(`§ ${path}`);
      }
    }
    if (unit.head && unit.head !== head) {
      ({ head } = unit);
      lines.push(`(${head.text})`);
    }
    lines.push(unit.text.length > maxChars * 2 ? unit.text.slice(0, maxChars * 2) + "…" : unit.text);
  }
  if (more > 0) {
    lines.push(`(${more} more parts match; raise max_chars to see them)`);
  }
  return lines.join("\n");
}

const asList = q => {
  const list = [].concat(q ?? []).flatMap(x => String(x).split("\n")).map(x => x.trim()).filter(Boolean);
  if (!list.length) {
    throw new UserError("question is required.");
  }
  if (list.length > 8) {
    throw new UserError("Ask at most 8 questions at a time.");
  }
  return list;
};

function report(questions, found, units, maxChars) {
  return questions.map((q, n) => (questions.length > 1 ? `${n + 1}. ${q}\n` : "") + render(units, found[n], maxChars)).join("\n\n");
}

/**
 * Answer questions about the page in a tab. With `wait` (ms) keep looking,
 * each time the page has changed, until all of them have an answer.
 */
export async function askPage(session, { question, tab, selector, max_chars = 2000, wait = 0 }) {
  const questions = asList(question);
  const config = system1Config();
  const end = Date.now() + wait;
  const known = new Map(); // unit text -> scores: only what is new gets judged
  let pause = 400;
  for (;;) {
    const outline = await session.call("page.outline", { tab, selector });
    if (outline.dialog) {
      return `A dialog is open and blocks the page: ${JSON.stringify(outline.dialog)}. Answer it with dialog_handle.`;
    }
    const { url, title } = outline.parts[0];
    const units = pageUnits(outline);
    const fresh = units.filter((u, i) => !known.has(u.model) && units.findIndex(x => x.model === u.model) === i);
    let complete = true;
    if (fresh.length) {
      const result = await judge(fresh, questions, { config, source: `${title} (${masked(url)})` });
      ({ complete } = result);
      fresh.forEach((u, i) => known.set(u.model, result.answers.map(a => a[i])));
    }
    const found = questions.map((_, n) => pick(units, units.map(u => known.get(u.model)[n]), max_chars));
    if (found.every(f => f.sure) || Date.now() + pause > end) {
      const head = `${title || "(no title)"} · ${url}`;
      const tail = complete ? "" : "\n(The page is so long that its end was not read; narrow it with selector.)";
      return `${head}\n${report(questions, found, units, max_chars)}${tail}`;
    }
    await new Promise(r => setTimeout(r, pause));
    pause = Math.min(pause * 1.5, 2000);
  }
}

/** The parts of any text that answer a question; for results of other tools. */
export async function askText(text, question, { max_chars = 2000, source } = {}) {
  const questions = asList(question);
  const units = textUnits(text);
  if (!units.length) {
    return text;
  }
  const { answers, complete } = await judge(units, questions, { about: "text", source });
  const found = questions.map((_, n) => pick(units, answers[n], max_chars));
  const shownParts = found.reduce((n, f) => n + f.chosen.length, 0);
  return `${report(questions, found, units, max_chars)}\n(${shownParts} of ${units.length} parts of a ${text.length}-character result${complete ? "" : ", whose end was not read"})`;
}
