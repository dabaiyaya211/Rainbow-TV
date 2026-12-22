// M10 (RAI-33): a LOCAL stand-in for the Rainbow backend, so the owner can get past the Rainbow
// login screen and open the "即梦账号" page on a computer that has no real Rainbow backend.
//
//   node scripts/rainbow/m10-owner-backend.ts            (Node 24; keep the window open)
//
// It is the same fake backend the automated tests use (tests/fixtures/rainbow-backend.ts): it listens only on
// 127.0.0.1:3310, accepts one made-up account (amy / correct-password) and shows a made-up balance.
// It has no real accounts, no real money and no connection to any outside service. Jimeng itself never
// goes through it. The Jimeng account and Jimeng points are handled only by the official `dreamina` tool.
import { startFakeRainbow } from '../../tests/fixtures/rainbow-backend.ts';

const port = Number(process.env.RAINBOW_FAKE_PORT ?? 3310);
const backend = await startFakeRainbow({ port });
console.log(`Local test backend is running at ${backend.url}`);
console.log('Login in RainbowTV with:  account = amy   password = correct-password   (made up, only for this test)');
console.log('Keep this window open while you test. Close it (or press Ctrl+C) when you are done.');
process.on('SIGINT', () => { void backend.close().then(() => process.exit(0)); });
