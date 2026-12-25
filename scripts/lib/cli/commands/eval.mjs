/** The synthetic fixture replay reads `args` itself, usage exit included. */
export async function evaluate(args) {
  const { runFixtureReplay } = await import('../../../analysis/lexical-fixture.mjs');
  return runFixtureReplay(args);
}
