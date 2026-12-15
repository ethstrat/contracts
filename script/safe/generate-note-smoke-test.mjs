#!/usr/bin/env node
// Main-Safe batch: SMOKE TEST for a freshly deployed EthStrategyConvertibleNote. Minter grants + hard debt cap only.
// A fresh note has maxDebt = uint256.max and bcf = 1e18, so the cap ships in the same batch as the minter grants.
// Does NOT touch the old note. Pricing/operators/approvals are set at go-live (generate-note-cutover.mjs).
// Usage: node --env-file=.env script/safe/generate-note-smoke-test.mjs --note <newNote> [--smoke-cap <CDT wei, default 10000e18>] [--out <path>]
// maxDebt = CDT totalSupply (read now; CDT is shared with the old note) + smoke cap.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { Interface, JsonRpcProvider, Contract, getAddress } from "ethers";

const { values: a } = parseArgs({ options: { note: { type: "string" }, "smoke-cap": { type: "string" }, out: { type: "string" } } });
if (!a.note) throw new Error("missing --note <newNoteAddr>");
if (!process.env.RPC_URL) throw new Error("set RPC_URL (node --env-file=.env)");
const dep = JSON.parse(readFileSync("script/deployments/1/config/deploymentAddresses.json", "utf8"));
const { multisigs, tripwire } = JSON.parse(readFileSync("script/deployments/1/config/internalAddresses.json", "utf8")).protocol;
const SAFE = multisigs.main;
const note = getAddress(a.note);
const oldNote = getAddress(dep["convertible-note"]);
assert.notEqual(note, oldNote, "--note must be the NEW note");
const { esETH, cdt, STRAT } = dep;
const SMOKE_CAP = BigInt(a["smoke-cap"] ?? 10_000n * 10n ** 18n);

const p = new JsonRpcProvider(process.env.RPC_URL);
const supply = await new Contract(cdt, ["function totalSupply() view returns (uint256)"], p).totalSupply();
const ctl = new Contract(tripwire.controller, ["function isGloballyTripped(address) view returns (bool)"], p);
if ((await p.getCode(note)) === "0x") console.warn(`!!! WARN: no code at ${note} (placeholder?)`);
else {
    const n = new Contract(note, ["function owner() view returns (address)", "function controller() view returns (address)"], p);
    assert.equal(await n.owner(), SAFE, "new note owner != main Safe");
    assert.equal(await n.controller(), tripwire.controller, "new note controller mismatch");
}

const tx = (label, to, contractName, signature, args) => ({ label, to, contractName, signature, args: args.map((x) => (typeof x === "bigint" ? x.toString() : x)) });
const maxDebt = supply + SMOKE_CAP;
const transactions = [
    tx(`SMOKE CAP: set new note maxDebt to CDT supply ${supply} + ${SMOKE_CAP}`, note, "EthStrategyConvertibleNote", "setMaxDebt(uint256)", [maxDebt]),
    tx("Grant new note CDT minter", cdt, "CdtToken", "manageMinter(address,bool)", [note, true]),
    tx("Grant new note STRAT minter", STRAT, "StratToken", "manageMinter(address,bool)", [note, true]),
    tx("Grant new note esETH minter", esETH, "esETH", "addMinter(address)", [note]),
];
// Constructor only registers (never trips), so this is normally absent.
if (await ctl.isGloballyTripped(note)) {
    console.warn("!!! FLAG: new note is globally tripped; adding resetGlobal");
    transactions.push(tx("Untrip new note", tripwire.controller, "TripwireController", "resetGlobal(address)", [note]));
}

// self-check
for (const t of transactions) {
    const i = new Interface([`function ${t.signature}`]);
    const name = t.signature.split("(")[0];
    const data = i.encodeFunctionData(name, t.args);
    assert.equal(i.encodeFunctionData(name, i.decodeFunctionData(name, data)), data);
    assert.notEqual(getAddress(t.to), oldNote, "smoke batch must not touch the old note");
    assert(!t.args.includes(oldNote), "old note in args");
}
assert.equal(transactions[0].to, note);
assert.equal(transactions[0].signature, "setMaxDebt(uint256)");
assert.equal(BigInt(transactions[0].args[0]), supply + SMOKE_CAP);
for (const [i, to, s] of [[1, cdt, "manageMinter(address,bool)"], [2, STRAT, "manageMinter(address,bool)"], [3, esETH, "addMinter(address)"]]) {
    assert.equal(transactions[i].to, to); assert.equal(transactions[i].signature, s); assert.equal(transactions[i].args[0], note);
}
assert(transactions.length <= 5);

const out = a.out ?? "script/safe/batches/note-smoke-test.json";
writeFileSync(out, JSON.stringify({
    description: `Convertible note SMOKE TEST for new note ${note}: maxDebt = CDT supply ${supply} + ${SMOKE_CAP} (CDT is shared with old note ${oldNote}, which keeps running untouched), then grant CDT/STRAT/esETH minter. New note keeps constructor defaults otherwise (bcf 1e18, BCF pricing, no esETH approvals, no extra tripwire operators) until the go-live batch.`,
    safeAddress: SAFE, chainId: 1, transactions,
}, null, 2) + "\n");
transactions.forEach((t, i) => console.log(`${i + 1}. ${t.label}`));
console.log(out);
let r = spawnSync("node", ["script/safe/export-tx-builder.mjs", out], { stdio: "inherit" });
if (r.status) process.exit(r.status);
r = spawnSync("node", ["script/safe/hash-batch.mjs", out, "--write"], { stdio: "inherit" });
if (r.status) process.exit(r.status);
