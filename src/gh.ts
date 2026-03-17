import { execFile } from "child_process";
import { promisify } from "util";

const exec = promisify(execFile);

const GH_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:${process.env.PATH}`,
};

function ghPath(): string {
  return process.env.GH_PATH || "/opt/homebrew/bin/gh";
}

export async function ghApi(args: string[]): Promise<string> {
  const { stdout } = await exec(ghPath(), args, {
    timeout: 15000,
    env: GH_ENV,
  });
  return stdout;
}

export async function ghGraphQL<T>(query: string): Promise<T> {
  const stdout = await ghApi(["api", "graphql", "-f", `query=${query}`]);
  return JSON.parse(stdout);
}

export async function ghRest<T>(endpoint: string): Promise<T> {
  const stdout = await ghApi(["api", endpoint]);
  return JSON.parse(stdout);
}

export async function ghRestPost(endpoint: string): Promise<void> {
  await ghApi(["api", endpoint, "--method", "POST"]);
}

export async function ghRestPostJson(endpoint: string, fields: Record<string, string[]>): Promise<void> {
  const args = ["api", endpoint, "--method", "POST"];
  for (const [key, values] of Object.entries(fields)) {
    for (const value of values) {
      args.push("-f", `${key}[]=${value}`);
    }
  }
  await ghApi(args);
}

export function handleGhError(error: unknown): never {
  const msg = error instanceof Error ? error.message : String(error);

  if (msg.includes("ENOENT") || msg.includes("not found")) {
    throw new Error("GitHub CLI (gh) not found. Install it with: brew install gh");
  }
  if (msg.includes("auth")) {
    throw new Error("Not authenticated. Run: gh auth login");
  }
  throw new Error(`GitHub API error: ${msg}`);
}
