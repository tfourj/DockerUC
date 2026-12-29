import { describe, expect, test } from "bun:test";
import { HIDDEN, redactCompose, redactFile } from "../src/server/backups/redact";

const COMPOSE = `
name: shop # SECRET
x-common: &common
  TOKEN: SECRET
services:
  app:
    image: app:1
    ports: ["80:80"]
    command: run --password SECRET
    environment:
      <<: *common
      PIN: 1234567
      DATABASE_URL: postgres://app:SECRET@db/app
    build: { args: { KEY: SECRET } }
    healthcheck: { test: ["CMD", "curl", "-u", "a:SECRET"] }
    labels: ["traefik.auth=SECRET"]
    unknown_setting: SECRET
  db:
    image: postgres:18
    environment:
      - POSTGRES_PASSWORD=SECRET=x
      - FROM_HOST
      - "SECRET with spaces"
volumes:
  share: { driver_opts: { o: "username=a,password=SECRET" } }
configs:
  file: { content: SECRET }
`;

describe("secrets in compose files", () => {
  test("only values known to be harmless are kept", () => {
    const text = redactCompose(COMPOSE)!;
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("1234567");
    const { name, services } = Bun.YAML.parse(text) as { name: string; services: Record<string, any> };
    expect(name).toBe("shop");
    expect(services.app).toMatchObject({ image: "app:1", ports: ["80:80"], command: HIDDEN });
    expect(services.app.environment).toEqual({ TOKEN: HIDDEN, PIN: HIDDEN, DATABASE_URL: HIDDEN });
    expect(services.db.environment).toEqual([`POSTGRES_PASSWORD=${HIDDEN}`, "FROM_HOST", HIDDEN]);
  });

  test("files that are not compose files or cannot be read are not shown", () => {
    for (const path of ["/srv/.env", "/srv/prod.env", "/srv/yml", "/srv/a.yml.bak"]) {
      expect(redactFile({ path, content: "a: SECRET" })).toEqual({ path, content: null });
    }
    for (const content of ["a: [SECRET", "SECRET", "- SECRET", ""]) expect(redactCompose(content)).toBeNull();
  });
});
