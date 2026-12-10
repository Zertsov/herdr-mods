// Mod settings: one dialog for every mod with a settings.schema.json (see schema.js).
// Each mod's values go in its own JSON file in its folder. A file is written only if
// it still holds what the dialog read (writeTextFile's `expected`), so an edit made by
// hand while the dialog is open is never overwritten. Cmd-S saves, Esc closes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { appHome, exec, home, readTextFile, writeTextFile, pickFolder, props, closeOverlay, theme } from "herdr";
import { SCHEMA, parseSchema, parseConfig, formValue, merge } from "./schema.js";

const MODS = `${appHome()}/mods`;
const tilde = (p) => (p === home() ? "~" : p.startsWith(`${home()}/`) ? `~${p.slice(home().length)}` : p);

// The mods with a schema, by folder name.
async function schemaMods() {
  const r = await exec("find", [MODS, "-mindepth", "2", "-maxdepth", "2", "-name", SCHEMA]);
  if (r.code !== 0) throw new Error((r.stderr || "could not list the mods folder").trim());
  return r.stdout.split("\n").filter(Boolean).map((p) => p.slice(MODS.length + 1).split("/")[0]).sort();
}

export default class ModSettings extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.sections = [];
    this.selected = null; // the shown section's mod; the first one when unset or gone
    this.loading = true;
    this.error = null;
    this.saving = false;
    this.load(cx);
  }

  close() { closeOverlay(props().overlay); }

  shown() { return this.sections.find((s) => s.mod === this.selected) ?? this.sections[0] ?? null; }

  // Input states live until released; drop the old form's before building a new one.
  free() {
    for (const s of this.sections) {
      for (const c of Object.values(s.controls ?? {})) {
        c.state?.release();
        for (const r of c.rows ?? []) { r.k.release(); r.v.release(); }
      }
    }
  }

  async load(cx) {
    this.loading = true;
    this.error = null;
    cx.notify();
    this.free();
    try {
      const mods = await schemaMods();
      this.sections = [];
      for (const mod of mods) this.sections.push(await this.section(mod));
    } catch (e) {
      this.sections = [];
      this.error = e?.message ?? String(e);
    }
    this.loading = false;
    cx.notify();
    this.handle.focus();
  }

  // One mod's schema, file and form. A broken schema or file shows as that section's
  // error, and the section is left out of Save.
  async section(mod) {
    const dir = `${MODS}/${mod}`;
    let schema;
    try { schema = parseSchema(mod, await readTextFile(`${dir}/${SCHEMA}`)); }
    catch (e) { return { mod, title: mod, path: `${dir}/${SCHEMA}`, error: e?.message ?? String(e) }; }
    const path = `${dir}/${schema.file}`, text = await readTextFile(path);
    let config;
    try { config = parseConfig(schema.file, text); }
    catch (e) { return { mod, title: schema.title, path, error: e?.message ?? String(e) }; }
    const controls = {};
    for (const f of schema.fields) controls[f.key] = this.control(f, formValue(f, config));
    return { mod, title: schema.title, schema, path, text, config, controls, error: null };
  }

  changed = (_e, cx) => { this.error = null; cx.notify(); };

  control(f, value) {
    const placeholder = f.default ? `Default: ${f.default}` : "";
    if (f.kind === "multiline") {
      const state = TextareaState.new({ value, placeholder });
      // Auto-grow measures before the dialog has its width, so start tall enough for a
      // paragraph and let it grow from there.
      state.set_auto_grow(5, 12);
      state.on("change", this.changed);
      return { state };
    }
    if (f.kind === "text" || f.kind === "path") {
      const state = InputState.new({ value, placeholder });
      state.on("change", this.changed);
      return { state };
    }
    if (f.kind === "map") return { rows: value.map(([k, v]) => this.row(f, k, v)) };
    return { value };
  }

  row(f, k = "", v = "") {
    const r = { k: InputState.new({ value: k, placeholder: f.keyLabel }), v: InputState.new({ value: v, placeholder: f.valueLabel }) };
    r.k.on("change", this.changed);
    r.v.on("change", this.changed);
    return r;
  }

  form(s) {
    const form = {};
    for (const f of s.schema.fields) {
      const c = s.controls[f.key];
      form[f.key] = c.state ? c.state.value() : c.rows ? c.rows.map((r) => [r.k.value(), r.v.value()]) : c.value;
    }
    return form;
  }

  // Checks every section before writing any, so one bad value saves nothing.
  async save(cx) {
    if (this.saving || this.loading) return;
    const writes = [];
    for (const s of this.sections.filter((s) => s.schema)) {
      let next;
      try { next = merge(s.schema, s.config, this.form(s)); }
      catch (e) { this.error = `${s.title}: ${e?.message ?? e}`; this.selected = s.mod; cx.notify(); return; }
      if (JSON.stringify(next) !== JSON.stringify(s.config)) writes.push({ s, next, text: `${JSON.stringify(next, null, 2)}\n` });
    }
    this.saving = true;
    this.error = null;
    cx.notify();
    for (const w of writes) {
      try {
        await writeTextFile(w.s.path, w.text, w.s.text);
        w.s.text = w.text;
        w.s.config = w.next;
      } catch (e) {
        this.selected = w.s.mod;
        this.error = `${w.s.title}: ${tilde(w.s.path)} changed on disk or could not be written (${e?.message ?? e}). Reload to see the file as it is now.`;
        this.saving = false;
        cx.notify();
        return;
      }
    }
    this.saving = false;
    this.close();
  }

  async pick(state, cx) {
    const dir = await pickFolder({ prompt: "Choose" });
    if (!dir) return;
    state.set_value(tilde(dir));
    this.changed(null, cx);
  }

  key(e, cx) {
    if (e.key === "escape") { this.close(); cx.stop_propagation(); }
    else if (e.key === "s" && e.modifiers.platform) { this.save(cx); cx.stop_propagation(); }
  }

  render() {
    const t = theme();
    const button = (id, text, primary, action) => h_flex().id(id).h(30).px(12).items_center().rounded(8).flex_none()
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    const frame = (el) => el.px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    const input = (state) => frame(Input.new(state).h(32));

    const control = (s, f) => {
      const c = s.controls[f.key], id = `${s.mod}-${f.key}`;
      switch (f.kind) {
        case "text": return input(c.state);
        case "multiline": return frame(Textarea.new(c.state).py(6));
        case "path": return h_flex().gap(6).child(div().flex_1().child(input(c.state)))
          .child(button(`${id}-pick`, "Choose…", false, (_e, cx) => this.pick(c.state, cx)));
        case "switch": return h_flex().id(id).gap(8).items_center().cursor_pointer()
          .on_click((_e, cx) => { c.value = !c.value; this.changed(null, cx); })
          .child(h_flex().w(32).h(18).p(2).rounded_full().bg(c.value ? t.accent : t.input).when(c.value, (el) => el.justify_end())
            .child(div().w(14).h(14).rounded_full().bg(c.value ? t.accent_foreground : t.foreground)))
          .child(div().text_size(12.5).child(c.value ? "On" : "Off"));
        case "choice": return h_flex().gap(4).flex_wrap().children(f.choices.map((ch) => {
          const on = c.value === ch.value;
          return h_flex().id(`${id}-${ch.value}`).h(28).px(10).items_center().rounded(7).cursor_pointer().text_size(12.5)
            .border_1().border_color(on ? t.accent : t.input).bg(on ? t.selected : t.raised)
            .on_click((_e, cx) => { c.value = ch.value; this.changed(null, cx); }).child(ch.label);
        }));
        case "map": return v_flex().gap(6)
          .children(c.rows.map((r, i) => h_flex().gap(6)
            .child(div().w(170).flex_none().child(input(r.k)))
            .child(div().flex_1().child(input(r.v)))
            .child(button(`${id}-rm-${i}`, "×", false, (_e, cx) => {
              r.k.release(); r.v.release();
              c.rows = c.rows.filter((x) => x !== r);
              this.changed(null, cx);
            }))))
          .child(h_flex().child(button(`${id}-add`, `Add ${f.keyLabel}`, false, (_e, cx) => {
            c.rows = [...c.rows, this.row(f)];
            this.changed(null, cx);
          })));
        default: {
          const _exhaustive = f.kind;
          throw new Error(`Unhandled field kind: ${String(_exhaustive)}`);
        }
      }
    };

    const note = (text) => div().text_size(12.5).text_color(t.dim).child(text);

    // Left: one row per mod. A mod whose schema or file is broken carries a dot.
    const nav = (s, on) => h_flex().id(`ms-nav-${s.mod}`).h(30).px(10).gap(8).items_center().rounded(7).cursor_pointer()
      .text_size(13).when(on, (el) => el.bg(t.selected).font_medium()).when(!on, (el) => el.text_color(t.muted).hover((st) => st.bg(t.hover)))
      .on_click((_e, cx) => { this.selected = s.mod; cx.notify(); })
      .child(div().flex_1().child(s.title))
      .when(Boolean(s.error), (el) => el.child(div().w(6).h(6).rounded_full().bg(t.blocked)));

    // Right: the selected mod's fields.
    const page = (s) => [
      v_flex().gap(2)
        .child(div().text_size(15).font_semibold().child(s.title))
        .child(div().text_size(11.5).text_color(t.dim).child(tilde(s.path))),
      s.error ? div().text_size(12).text_color(t.blocked).child(s.error) : null,
      ...(s.schema?.fields ?? []).map((f) => v_flex().gap(6)
        .child(div().text_size(12.5).font_medium().child(f.label))
        .when(Boolean(f.description), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(f.description)))
        .child(control(s, f))),
    ].filter(Boolean);

    const current = this.shown();
    const body = this.loading ? [note("Loading…")]
      : current ? page(current)
      : [note(`No mod has a ${SCHEMA} yet.`)];

    return v_flex().id("mod-settings").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground)
      .child(v_flex().gap(4).px(18).pt(16).pb(12).border_b_1().border_color(t.border)
        .child(h_flex().items_center()
          .child(div().flex_1().text_size(15).font_semibold().child("Mod settings"))
          .child(div().text_size(11).text_color(t.dim).child("Esc")))
        .child(div().text_size(11.5).text_color(t.dim).child("Each mod keeps these in its own file. Leave a field empty to use its default.")))
      .child(h_flex().flex_1().min_h(0).items_stretch()
        .child(v_flex().id("mod-settings-nav").w(170).flex_none().p(8).gap(2).overflow_y_scroll().border_r_1().border_color(t.border)
          .children(this.loading ? [] : this.sections.map((s) => nav(s, s === current))))
        .child(div().flex_1().min_h(0).relative()
          .child(v_flex().id("mod-settings-body").absolute().inset_0().overflow_y_scroll().px(22).py(18).gap(16).children(body))))
      .child(h_flex().gap(8).px(18).py(12).items_center().border_t_1().border_color(t.border)
        .child(div().flex_1().text_size(12).text_color(t.blocked).child(this.error ?? ""))
        .child(button("ms-reload", "Reload", false, (_e, cx) => this.load(cx)))
        .child(button("ms-cancel", "Cancel", false, () => this.close()))
        .child(button("ms-save", this.saving ? "Saving…" : "Save", true, (_e, cx) => this.save(cx))));
  }
}
