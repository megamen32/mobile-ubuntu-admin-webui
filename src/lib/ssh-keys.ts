import type { Bridge } from "@/lib/bridge";

/**
 * List the private keys in the signed-in user's ~/.ssh/ — used by the manage
 * servers UI to populate the key dropdown when adding a server.
 */
export async function listSshKeys(bridge: Bridge): Promise<string[]> {
  const notKeys = ["known_hosts", "known_hosts.old", "authorized_keys", "config"];
  try {
    return (await bridge.list("~/.ssh"))
      .filter((f) => !f.isDir && f.size <= 100 * 1024)
      .map((f) => f.name)
      .filter((n) => !n.startsWith(".") && !n.endsWith(".pub") && !notKeys.includes(n))
      .sort();
  } catch {
    return [];
  }
}
