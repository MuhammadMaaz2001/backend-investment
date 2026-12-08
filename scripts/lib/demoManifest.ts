import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * The record of what the real-catalog demo seed has made, kept OUTSIDE the repository (it holds ids of development rows, nothing else: no names,
 * no emails, no secrets) so that running the seed again finds its own work and carries on from where it stopped instead of making it twice.
 *
 *   ids    scenario key -> the id of the row it made (an investment, a project, a ticket ...)
 *   steps  step key -> when it finished
 *   people role -> the investor profile (or agent) chosen for it, so a rerun gives the same person the same part
 */
export interface DemoManifest {
  version: 1;
  ids: Record<string, string>;
  steps: Record<string, string>;
  people: Record<string, string>;
}

export const DEFAULT_MANIFEST_PATH = join(homedir(), "investment-portal-demo", "real-demo-manifest.json");

/** The manifest must live outside the repository: a path inside it is refused, so a record of dev ids can never be committed by accident. */
export function assertManifestOutsideRepo(path: string, repoRoot: string): void {
  const file = resolve(path);
  const root = resolve(repoRoot);
  if (file === root || file.startsWith(root + "\\") || file.startsWith(root + "/")) {
    throw new Error("[demo-seed] The manifest must be kept outside the repository.");
  }
}

const empty = (): DemoManifest => ({ version: 1, ids: {}, steps: {}, people: {} });

export class ManifestStore {
  private data: DemoManifest;

  constructor(readonly path: string) {
    this.data = existsSync(path) ? this.parse(readFileSync(path, "utf8")) : empty();
  }

  private parse(text: string): DemoManifest {
    const raw = JSON.parse(text) as Partial<DemoManifest>;
    if (raw.version !== 1) throw new Error("[demo-seed] The manifest is not a version this seed understands.");
    return { version: 1, ids: raw.ids ?? {}, steps: raw.steps ?? {}, people: raw.people ?? {} };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    renameSync(tmp, this.path);
  }

  id(key: string): string | undefined {
    return this.data.ids[key];
  }

  setId(key: string, id: string): void {
    this.data.ids[key] = id;
    this.save();
  }

  person(role: string): string | undefined {
    return this.data.people[role];
  }

  setPerson(role: string, id: string): void {
    this.data.people[role] = id;
    this.save();
  }

  done(step: string): boolean {
    return step in this.data.steps;
  }

  markDone(step: string, at: Date = new Date()): void {
    this.data.steps[step] = at.toISOString();
    this.save();
  }

  snapshot(): DemoManifest {
    return JSON.parse(JSON.stringify(this.data)) as DemoManifest;
  }
}
