import { call, failedSignIn } from './harness.mjs';

/**
 * Fails password sign-ins for `admin.username` alternately on instance A and instance B, five in all (the count that
 * starts the wait), and then asks both instances, with a wrong password and with the right one, whether the username
 * is waiting. `shared` is true only when both answer 429 with a Retry-After: the counters are one set, not two.
 * The same probe is the shared-throttle check (it must report true) and its negative control (false on a memory limiter).
 */
export async function throttleSharedAcrossInstances(baseA, baseB, admin) {
  const bases = [baseA, baseB];
  const failures = [];
  for (let i = 0; i < 5; i++) failures.push((await failedSignIn(bases[i % 2], admin.username)).status);
  const wrongA = await failedSignIn(baseA, admin.username);
  const wrongB = await failedSignIn(baseB, admin.username);
  const right = async (base) => {
    const answer = await call(base, 'POST', '/api/v1/auth/password/sign-in', { json: { username: admin.username, password: admin.password } });
    return { status: answer.status, retryAfter: answer.headers.get('retry-after') ?? 'none' };
  };
  const rightPassword = { a: await right(baseA), b: await right(baseB) };
  const after = { a: wrongA.status, b: wrongB.status };
  return {
    shared: wrongA.status === 429 && wrongB.status === 429 && Boolean(wrongA.retryAfter) && Boolean(wrongB.retryAfter),
    failures,
    after,
    retryAfter: { a: wrongA.retryAfter, b: wrongB.retryAfter },
    rightPassword,
  };
}
