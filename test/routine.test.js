const test = require("node:test");
const assert = require("node:assert");
const { createRoutineTrigger } = require("../assistant/routine");

function setup() {
  process.env.ROUTINE_FIRE_URL = "https://example.invalid/fire";
  process.env.ROUTINE_FIRE_TOKEN = "dummy";
  let t = 1_000_000;
  const calls = [];
  const r = createRoutineTrigger({ now: () => t, post: async (...a) => { calls.push(a); return { status: 200 }; } });
  return { r, calls, advance: (ms) => (t += ms) };
}

test("進行：只限郭律師", async () => {
  const { r, calls } = setup();
  assert.match(await r.fire({ lawyer: "吳律師" }), /只限郭律師/);
  assert.equal(calls.length, 0);
});

test("進行：觸發並帶 Bearer 權杖，10 分鐘冷卻", async () => {
  const { r, calls, advance } = setup();
  assert.match(await r.fire({ lawyer: "郭律師" }), /已啟動/);
  assert.equal(calls[0][2].headers.Authorization, "Bearer dummy");
  advance(5 * 60 * 1000);
  assert.match(await r.fire({ lawyer: "郭律師" }), /5 分鐘後/);
  advance(5 * 60 * 1000);
  assert.match(await r.fire({ lawyer: "郭律師" }), /已啟動/);
  assert.equal(calls.length, 2);
});

test("進行：未設定網址與權杖", async () => {
  delete process.env.ROUTINE_FIRE_URL;
  const r = createRoutineTrigger({ post: async () => assert.fail() });
  assert.match(await r.fire({ lawyer: "郭律師" }), /還沒設定好/);
});

test("進行：失敗不進冷卻", async () => {
  process.env.ROUTINE_FIRE_URL = "https://example.invalid/fire";
  process.env.ROUTINE_FIRE_TOKEN = "dummy";
  let n = 0;
  const r = createRoutineTrigger({ post: async () => { n++; const e = new Error("x"); e.response = { status: 401 }; throw e; } });
  assert.match(await r.fire({ lawyer: "郭律師" }), /權杖無效/);
  assert.match(await r.fire({ lawyer: "郭律師" }), /權杖無效/);
  assert.equal(n, 2);
});
