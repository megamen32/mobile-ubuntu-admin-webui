import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { test } from "node:test";
import { Bridge } from "@/lib/bridge";

/**
 * Checks the real su, PAM and sudo with a throwaway account:
 *   TEST_LINUX_USER=... TEST_LINUX_PASSWORD=... TEST_LINUX_ADMIN=1 npm test
 */
const { TEST_LINUX_USER: user, TEST_LINUX_PASSWORD: password, TEST_LINUX_ADMIN: admin } = process.env;

test("a real Linux account signs in with its own rights", { skip: !user && "TEST_LINUX_USER is not set" }, async () => {
  const [wrong, root, bridge] = await Promise.all([
    Bridge.login(user!, password + "x"),
    Bridge.login("root", "anything"),
    Bridge.login(user!, password!),
  ]);
  assert.equal(wrong, null);
  assert.equal(root, null);
  assert.ok(bridge);
  try {
    assert.equal((await bridge.exec("id -un")).stdout.trim(), user);
    assert.notEqual(userInfo().username, user, "run the tests as another user");
    assert.equal(bridge.admin, Boolean(admin));
    assert.equal((await bridge.exec("id -u", { root: true })).stdout.trim(), admin ? "0" : "");
    if (!admin) await assert.rejects(bridge.readFile("/etc/shadow"), { code: "EACCES" });

    let output = "";
    const exited = new Promise<void>((resolve) => {
      bridge.pty(80, 24, { onData: (d) => { output += d; }, onExit: () => resolve() })
        .then((pty) => pty.write("echo tty-$((40+2))-$(id -un); exit\n"));
    });
    await exited;
    assert.match(output, new RegExp(`tty-42-${user}`));
  } finally {
    bridge.close();
  }
  await assert.rejects(bridge.stat("/"), /Session ended/);
});
