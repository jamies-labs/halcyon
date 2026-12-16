import { expect, it } from "vitest";

const readmes = import.meta.glob<string>("/README.md", {
  eager: true,
  import: "default",
  query: "?raw",
});
const playGuide = readmes["/README.md"]
  ?.split(/^## Play it$/m)[1]
  ?.split(/^## /m)[0];
const [normalPlay = "", training = ""] =
  playGuide?.split(/^### Optional simulator training$/m) ?? [];

it("documents the explicit ephemeral simulator training mode", () => {
  const readme = readmes["/README.md"];
  expect(readme, "README.md must be present at the repository root").toBeTypeOf(
    "string",
  );
  expect(readme).toContain("`?sim=1&ch=N`");
  expect(readme).toContain("default campaign progression is sequential");
  expect(readme).toContain(
    "simulator sessions do not alter saved campaign progress",
  );
});

it("documents-optional-view-only-flight-recorder", () => {
  expect(normalPlay, "the normal-play guide").toContain(
    "Flight recorder — mission history (optional)",
  );
  expect(normalPlay).toContain("view-only recap");
  expect(normalPlay).toContain("not required to complete normal crew play");
  expect(normalPlay).not.toContain(
    "Test console (optional — not part of normal play)",
  );
});

it("documents-explicit-optional-test-console", () => {
  expect(training, "the optional simulator training guide").toContain(
    "Test console (optional — not part of normal play)",
  );
  expect(training).toContain("`?sim=1&ch=N`");
  expect(training).toContain(
    "simulator sessions do not alter saved campaign progress",
  );
});
