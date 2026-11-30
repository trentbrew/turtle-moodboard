import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const DEFAULT_PORT = 19557
export const API_VERSION = 1

export function packageRoot(): string {
  return resolve(dirname(import.meta.dir))
}

export function distDir(): string {
  return join(packageRoot(), "dist")
}

export function stateDir(): string {
  const xdg = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(xdg, "turtleos", "moodboard")
}

export function serverPidFile(): string {
  return join(stateDir(), "server.pid")
}

export function indexDbFile(): string {
  return join(stateDir(), "index.sqlite")
}

export function thumbsDir(): string {
  return join(stateDir(), "thumbs")
}

export function uploadsDir(): string {
  return join(stateDir(), "uploads")
}

export function videosWorkDir(): string {
  return join(stateDir(), "videos")
}

export function defaultMp4Dir(): string {
  return process.env.TURTLE_MP4_DIR || join(homedir(), "blobs", "videos")
}

export function boardsFile(): string {
  return join(stateDir(), "boards.json")
}

export function graphdSocketPath(): string {
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`
  return process.env.TURTLE_GRAPHD_SOCKET || join(runtime, "trellis", "graphd.sock")
}
