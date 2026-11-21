export function assertOnlyExpectedGroups(expectedGid, groups = process.getgroups()) {
  if (!Number.isSafeInteger(expectedGid) || expectedGid < 0 || !Array.isArray(groups) || groups.length > 1
    || groups.some((gid) => !Number.isSafeInteger(gid) || gid < 0)
    || groups.some((gid) => gid !== expectedGid)) {
    throw new Error('Sandbox child inherited unexpected supplementary groups');
  }
}

export function guardPiToolGroups() {
  const sharedTest = process.env.PI_SHARED_UID_TEST === '1';
  if (sharedTest) {
    if (process.getuid() === 0 || process.env.PI_PRODUCTION === '1') {
      throw new Error('Shared-group test mode is forbidden in production');
    }
    return;
  }
  assertOnlyExpectedGroups(Number(process.env.PI_EXPECTED_GID));
}
