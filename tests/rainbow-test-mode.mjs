// Rainbow (RAI-13): the upstream test suite checks the official OpenDesign behavior, so it runs with
// Rainbow mode off. Tests of the Rainbow channel switch it on for themselves (RAINBOW_MODE: 'on').
// The global marker survives tests that replace the whole process.env.
process.env.RAINBOW_MODE ??= 'off';
globalThis.__RAINBOW_DEV_MODE__ = process.env.RAINBOW_MODE;
