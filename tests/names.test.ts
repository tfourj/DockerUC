import { describe, expect, test } from "bun:test";
import { displayNames, serviceLabel, withoutDeployment } from "../src/shared/names";

const ID = "m8tsi8bvcx4f7dotlhtidm62";
const names = (service: string, resourceName: string | null, project = ID) => {
  const { projectName, serviceName } = displayNames({ project, service, resourceName });
  return [projectName, serviceName];
};

describe("display names", () => {
  test("a Coolify project gets the name of its resource", () => {
    expect(names("beszel-agent", "monitoring")).toEqual(["monitoring", "beszel-agent"]);
    expect(names("beszel-agent", `beszel-agent-${ID}`)).toEqual(["beszel-agent", "beszel-agent"]);
  });

  test("a service named after the project or a deployment gets the name of its resource too", () => {
    for (const service of [ID, `${ID}-20261228T120501`, `${ID}-120501123456`, "own-prefix-20261228T120501"]) {
      expect(names(service, "my-app")).toEqual(["my-app", "my-app"]);
    }
    expect(names(`${ID}-pr-7`, "my-app")).toEqual(["my-app", "my-app-pr-7"]);
    expect(names(`${ID}-pr-7`, "my-app", `${ID}-pr-7`)).toEqual(["my-app-pr-7", "my-app-pr-7"]);
  });

  test("others keep their names", () => {
    expect(names("nginx", null, "web")).toEqual(["web", "nginx"]);
    expect(names("portainer", "x", "")).toEqual(["", "portainer"]);
    expect(withoutDeployment("app-2026")).toBeNull();
  });

  test("labels do not repeat a name", () => {
    expect(serviceLabel({ projectName: "web", serviceName: "nginx" })).toBe("web/nginx");
    expect(serviceLabel({ projectName: "app", serviceName: "app" })).toBe("app");
    expect(serviceLabel({ projectName: "", serviceName: "portainer" })).toBe("portainer");
  });
});
