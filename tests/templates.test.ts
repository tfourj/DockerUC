import { describe, expect, test } from "bun:test";
import { templateVars } from "../src/server/notify/templates";
import { EVENT_TYPES, TEMPLATE_VARIABLES, type EventType } from "../src/shared/events";
import { matchTemplatePreset, TEMPLATE_PRESETS } from "../src/shared/template-presets";
import {
  previewTemplate,
  renderMessage,
  renderTemplate,
  resolveTemplate,
  sampleTemplateVars,
} from "../src/shared/templates";

describe("templates", () => {
  test("replaces known variables and keeps unknown ones", () => {
    expect(renderTemplate("{image} on {server} ({nope})", { image: "nginx", server: "nas" })).toBe("nginx on nas ({nope})");
  });

  test("leaves out lines whose values are all empty", () => {
    const vars = { message: "M", error: "", version: "", image: "nginx" };
    expect(renderTemplate("{message}\n\nError {error}\nVersion {version}", vars)).toBe("M");
    expect(renderTemplate("{image} by {error}\nno values\n{nope}", vars)).toBe("nginx by \nno values\n{nope}");
  });

  test("an empty title or body falls back to the event's own", () => {
    const vars = { title: "T", message: "M", error: "" };
    expect(renderMessage({ title: "", body: "Error {error}" }, vars)).toEqual({ title: "T", body: "M" });
    expect(renderMessage({ title: "x", body: "y" }, vars)).toEqual({ title: "x", body: "y" });
  });

  test("counts only for grouped events", () => {
    const event = { type: "agent_updated", title: "T", message: "M", createdAt: new Date("2026-01-01T00:00:00Z") };
    expect(templateVars({ ...event, data: { server: "lb1, lb2", count: 2 } })).toMatchObject({
      server: "lb1, lb2",
      count: "2",
    });
    expect(templateVars({ ...event, data: { server: "lb1" } }).count).toBe("");
  });

  test("builds every variable from event data", () => {
    const vars = templateVars({
      type: "update_available",
      title: "T",
      message: "M",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      data: { server: "nas", image: "nginx:1", current: "1.27", latest: "1.29", count: 1, servers: ["a"] },
    });
    expect(vars).toMatchObject({ server: "nas", image: "nginx:1", current: "1.27", latest: "1.29", count: "1" });
    expect(Object.keys(vars).sort()).toEqual([...TEMPLATE_VARIABLES].sort());
    expect(vars.time).toContain("2026");
  });

  test("channel overrides win over global templates, which win over the default", () => {
    const global = { image_updated: { title: "G {image}", body: "GB" } };
    expect(resolveTemplate("image_updated", global, {})).toEqual({ title: "G {image}", body: "GB" });
    expect(resolveTemplate("image_updated", global, { titleTemplate: "C" })).toEqual({ title: "C", body: "GB" });
    expect(resolveTemplate("other", global, { bodyTemplate: "  " })).toEqual({ title: "{title}", body: "{message}" });
  });
});

describe("template previews", () => {
  const now = new Date("2026-01-01T12:00:00Z");

  test("every event type has sample variables for each template variable", () => {
    for (const type of EVENT_TYPES) {
      const vars = sampleTemplateVars(type, now);
      expect(Object.keys(vars).sort()).toEqual([...TEMPLATE_VARIABLES].sort());
      expect(vars.event).toBe(type);
      expect(vars.title).not.toBe("");
      expect(vars.message).not.toBe("");
    }
  });

  test("renders a template with the sample event", () => {
    const preview = previewTemplate("image_updated", { title: "{title}", body: "{service} is {latest} {nope}" }, now);
    expect(preview).toEqual({ title: "nginx updated on nas", body: "nginx is 1.29.0 {nope}" });
  });
});

describe("template presets", () => {
  const variable = new RegExp(`\\{(?!(?:${TEMPLATE_VARIABLES.join("|")})\\})[a-z_]+\\}`, "i");

  test("every preset covers each event type with known variables", () => {
    for (const preset of TEMPLATE_PRESETS) {
      expect(Object.keys(preset.templates).sort()).toEqual([...EVENT_TYPES].sort());
      for (const template of Object.values(preset.templates)) {
        expect(template.title).not.toBe("");
        expect(template.body).not.toBe("");
        expect(`${template.title} ${template.body}`).not.toMatch(variable);
      }
    }
  });

  test("preset ids are unique and each preset matches only itself", () => {
    expect(new Set(TEMPLATE_PRESETS.map((p) => p.id)).size).toBe(TEMPLATE_PRESETS.length);
    for (const preset of TEMPLATE_PRESETS) expect(matchTemplatePreset(preset.templates)?.id).toBe(preset.id);
  });

  test("no saved templates match the default preset and edits match none", () => {
    expect(matchTemplatePreset({})?.id).toBe("default");
    expect(matchTemplatePreset({ login: { title: "Sign-in", body: "{message}" } })).toBeUndefined();
  });

  const now = new Date("2026-01-01T12:00:00Z");
  const preview = (id: string, type: EventType) =>
    previewTemplate(type, TEMPLATE_PRESETS.find((p) => p.id === id)!.templates[type], now);

  const updates = "web/nginx: 1.27.3 → 1.29.0\nmedia/jellyfin: 10.10.3 → 10.10.6";

  test("icon presets write the message themselves with icons", () => {
    expect(preview("icon-default", "image_updated")).toEqual({
      title: "✅ nginx updated on nas",
      body: "nginx went from 1.27.3 to 1.29.0\n🖥️ nas",
    });
    expect(preview("icon-minimal", "update_available").body).toBe(`⬆️ ${updates}`);
    expect(preview("minimal", "docker_unreachable").body).toBe("permission denied");
  });

  test("simplified presets show changes as from and to", () => {
    expect(preview("simple", "image_updated")).toEqual({ title: "Updated nginx", body: "nas: 1.27.3 → 1.29.0" });
    expect(preview("icon-simple", "image_updated").body).toBe("nas: 1.27.3 ➡️ 1.29.0");
    expect(preview("simple", "update_available").body).toBe(updates);
    expect(preview("simple", "agent_updated").body).toBe("nas, pi, vps → v1.5.0");
  });

  test("presets leave out values an event does not carry", () => {
    expect(preview("icon-detailed", "docker_recovered").body).toMatch(/^Docker is reachable on nas again\n🕒 /);
    expect(preview("minimal", "login").body).toBe(sampleTemplateVars("login", now).message);
  });

  test("every preset renders a title and body for each example event", () => {
    for (const preset of TEMPLATE_PRESETS) {
      for (const type of EVENT_TYPES) {
        const { title, body } = preview(preset.id, type);
        expect(title).not.toBe("");
        expect(body).not.toMatch(/^$|\n$|\{/);
      }
    }
  });
});
