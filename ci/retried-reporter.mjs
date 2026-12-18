// A reporter for Vitest, used by the three suites (server, web, program).
//
// At GitHub a test that fails is tried again, up to twice (`retry` in the configs, only where CI is set): one race in a
// test must not cost a whole paid run of about 95 minutes, as it did twice on 14.12.2026. A test that needed a second
// attempt still has something to say, and the usual report does not show it at all. So this reporter names every such
// test at the end of its suite. The lines that begin with RETRIED are read after every run at GitHub, and each test
// named there is looked into on the PC, where nothing is tried again.
export default class RetriedReporter {
  onTestRunEnd(testModules) {
    const lines = [];
    for (const module of testModules) {
      for (const test of module.children.allTests()) {
        const retries = test.diagnostic()?.retryCount ?? 0;
        if (retries > 0) {
          lines.push(`RETRIED ${module.relativeModuleId} > ${test.fullName} (${test.result().state} after ${retries + 1} attempts)`);
        }
      }
    }
    console.log(lines.length === 0 ? 'RETRIED none' : `${lines.join('\n')}\nRETRIED ${lines.length} in all`);
  }
}
