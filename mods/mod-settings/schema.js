// A mod's settings.schema.json, and the config file it describes.
//
//   {
//     "title": "PRs",                 shown as the section's heading (default: the mod's folder)
//     "file": "config.json",          the mod's own JSON file the values go in (default)
//     "fields": [
//       { "key": "space", "kind": "text", "label": "Review space", "default": "Reviews",
//         "description": "…", "must_contain": "{url}" },
//       { "key": "clones", "kind": "map", "label": "Clones", "key_label": "…", "value_label": "…" },
//       { "key": "detail", "kind": "choice", "label": "…", "default": "short",
//         "choices": [{ "value": "short", "label": "Short" }, { "value": "full", "label": "Full" }] }
//     ]
//   }
//
// Kinds: text, multiline, path (text with a folder picker), switch, choice, map
// (string keys to string values). A field left empty, or set to its default, is left
// out of the file, so the mod's own default applies. Keys the schema does not name
// are kept as they are.

export const SCHEMA = "settings.schema.json";
const KINDS = new Set(["text", "multiline", "path", "switch", "choice", "map"]);
const TEXT = new Set(["text", "multiline", "path"]);
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// One file name in the mod's own folder: no folders, no hidden files.
const FILE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/;

const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function field(f, i, seen) {
  const at = `fields[${i}]`;
  if (!isObject(f)) throw new Error(`${at} must be an object`);
  if (typeof f.key !== "string" || !KEY.test(f.key) || f.key === "__proto__") throw new Error(`${at}.key must be a name like "worktrees"`);
  if (seen.has(f.key)) throw new Error(`${at}.key "${f.key}" is used twice`);
  seen.add(f.key);
  if (!KINDS.has(f.kind)) throw new Error(`${at}.kind must be one of ${[...KINDS].join(", ")}`);
  if (!nonEmpty(f.label)) throw new Error(`${at}.label must not be empty`);
  const out = { key: f.key, kind: f.kind, label: f.label, description: nonEmpty(f.description) ? f.description : null };
  if (TEXT.has(f.kind)) {
    if (f.default !== undefined && typeof f.default !== "string") throw new Error(`${at}.default must be text`);
    out.default = f.default ?? "";
    out.mustContain = nonEmpty(f.must_contain) ? f.must_contain : null;
    if (out.mustContain && out.default && !out.default.includes(out.mustContain)) throw new Error(`${at}.default must contain "${out.mustContain}"`);
  } else if (f.kind === "switch") {
    if (typeof f.default !== "boolean") throw new Error(`${at}.default must be true or false`);
    out.default = f.default;
  } else if (f.kind === "choice") {
    const ok = Array.isArray(f.choices) && f.choices.length >= 2 && f.choices.every((c) => isObject(c) && nonEmpty(c.value) && nonEmpty(c.label));
    if (!ok) throw new Error(`${at}.choices must be two or more {value, label}`);
    out.choices = f.choices.map((c) => ({ value: c.value, label: c.label }));
    if (new Set(out.choices.map((c) => c.value)).size !== out.choices.length) throw new Error(`${at}.choices repeat a value`);
    if (!out.choices.some((c) => c.value === f.default)) throw new Error(`${at}.default must be one of its choices`);
    out.default = f.default;
  } else {
    out.keyLabel = nonEmpty(f.key_label) ? f.key_label : "Key";
    out.valueLabel = nonEmpty(f.value_label) ? f.value_label : "Value";
    out.default = {};
  }
  return out;
}

// Throws with the first problem, so a broken schema shows as one clear line.
export function parseSchema(mod, text) {
  let s;
  try { s = JSON.parse(text); } catch (e) { throw new Error(`${SCHEMA}: ${e?.message ?? e}`); }
  if (!isObject(s)) throw new Error(`${SCHEMA} must be an object`);
  const file = s.file ?? "config.json";
  if (typeof file !== "string" || !FILE.test(file)) throw new Error(`${SCHEMA}: file must be a .json file name in the mod's folder`);
  if (!Array.isArray(s.fields) || s.fields.length === 0) throw new Error(`${SCHEMA}: fields must be a list of one or more fields`);
  const seen = new Set();
  return { mod, title: nonEmpty(s.title) ? s.title : mod, file, fields: s.fields.map((f, i) => field(f, i, seen)) };
}

// The config file's text as an object: absent is {}, anything else not an object throws.
export function parseConfig(file, text) {
  if (text === null) return {};
  let c;
  try { c = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON (${e?.message ?? e}): fix it by hand`); }
  if (!isObject(c)) throw new Error(`${file} must be a JSON object: fix it by hand`);
  return c;
}

// What the form starts with: the file's value when it fits the field, else unset
// ("" for text, the default for switches and choices, no rows for maps).
export function formValue(f, config) {
  const v = Object.hasOwn(config, f.key) ? config[f.key] : undefined;
  if (TEXT.has(f.kind)) return typeof v === "string" ? v : "";
  if (f.kind === "switch") return typeof v === "boolean" ? v : f.default;
  if (f.kind === "choice") return f.choices.some((c) => c.value === v) ? v : f.default;
  return isObject(v) ? Object.entries(v).filter(([, x]) => typeof x === "string") : [];
}

// The config with the form's values in place. `form` maps each field key to what
// formValue returns (map rows as [key, value] pairs). Throws on a value the mod
// would refuse, before anything is written.
export function merge(schema, config, form) {
  const next = { ...config };
  for (const f of schema.fields) {
    let v = form[f.key];
    if (TEXT.has(f.kind)) {
      v = String(v ?? "").trim();
      if (v && f.mustContain && !v.includes(f.mustContain)) throw new Error(`${f.label} must contain "${f.mustContain}"`);
      if (v) next[f.key] = v; else delete next[f.key];
    } else if (f.kind === "map") {
      const out = {};
      for (const [k, x] of v ?? []) {
        const key = String(k ?? "").trim(), value = String(x ?? "").trim();
        if (!key && !value) continue;
        if (!key || !value) throw new Error(`${f.label}: fill in both ${f.keyLabel} and ${f.valueLabel}, or remove the row`);
        if (key === "__proto__" || Object.hasOwn(out, key)) throw new Error(`${f.label}: "${key}" is listed twice`);
        out[key] = value;
      }
      if (Object.keys(out).length) next[f.key] = out; else delete next[f.key];
    } else if (v === f.default) {
      delete next[f.key];
    } else {
      next[f.key] = v;
    }
  }
  return next;
}
