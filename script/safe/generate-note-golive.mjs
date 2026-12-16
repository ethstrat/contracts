#!/usr/bin/env node
// Main-Safe batch: single-batch GO-LIVE for a new convertible note: minter grants, old-note
// bonding closed, new-note operators/pricing/approvals, real cap last. No smoke cap (it was only a staging step).
// Usage: node --env-file=.env script/safe/generate-note-golive.mjs --new-note <addr> --max-debt <newCapWei> \
//   [--old-note <addr, default deploymentAddresses["convertible-note"]>] \
//   --nav-floor <wei, required> [--esEthRate <wei, default 0.85e18>] [--premium <wei, default 0.4e18>] \
//   [--encumbered-approval <esETH wei>] [--unencumbered-approval <esETH wei>] [--out <path>]
// Old note: setMaxDebt(0) only. maxDebt is checked only in bond(); convert*/redeemCdtForUsdNotional* never read it,
// so existing holders keep converting. Old note minter roles (CDT burnFrom, STRAT mint) and tripwire state untouched;
// its esETH approvals are reduced to 110% of outstanding entitlements (see below).
// New note: CDT/STRAT/esETH minter grants first, then fixed pricing (floor first: fixed mode reverts NavFloorRequired at floor 0), tripwire operators copied,
// esETH approvals, real cap. bcf is not set (unused in fixed mode).
// esETH approvals default to 100e18 (matching the old note's): convert(), convertPartial() and
// redeemCdtForUsdNotional() pull conversionEntitlementEth from these Safes, so 0.005e18 reverts any real conversion.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { Interface, JsonRpcProvider, Contract, getAddress, ZeroAddress } from "ethers";

const { values: a } = parseArgs({
    options: {
        "new-note": { type: "string" },
        "old-note": { type: "string" },
        "max-debt": { type: "string" },
        esEthRate: { type: "string" },
        premium: { type: "string" },
        "nav-floor": { type: "string" },
        "encumbered-approval": { type: "string" },
        "unencumbered-approval": { type: "string" },
        out: { type: "string" },
    },
});
if (!a["new-note"] || !a["max-debt"] || !a["nav-floor"]) throw new Error("missing --new-note <addr>, --max-debt <newCapWei> or --nav-floor <wei>");
if (!process.env.RPC_URL) throw new Error("set RPC_URL (node --env-file=.env)");
const dep = JSON.parse(readFileSync("script/deployments/1/config/deploymentAddresses.json", "utf8"));
const { multisigs, tripwire } = JSON.parse(readFileSync("script/deployments/1/config/internalAddresses.json", "utf8")).protocol;
const SAFE = multisigs.main;
const ENCUMBERED = multisigs.encumbered;
const TREASURY_MANAGER = multisigs.unencumbered;
const newNote = getAddress(a["new-note"]);
const oldNote = getAddress(a["old-note"] ?? dep["convertible-note"]);
assert.notEqual(newNote, oldNote, "--new-note must differ from the old note");
const { esETH, cdt, STRAT } = dep;
const E18 = 10n ** 18n;
const MAX_DEBT = BigInt(a["max-debt"]);
const ENC_APPROVAL = BigInt(a["encumbered-approval"] ?? 100n * 10n ** 18n);
const UNENC_APPROVAL = BigInt(a["unencumbered-approval"] ?? 100n * 10n ** 18n);

const p = new JsonRpcProvider(process.env.RPC_URL);
const supply = await new Contract(cdt, ["function totalSupply() view returns (uint256)"], p).totalSupply();
if (MAX_DEBT < supply) throw new Error(`--max-debt ${MAX_DEBT} < current CDT totalSupply ${supply}`);
const old = new Contract(oldNote, ["function maxDebt() view returns (uint256)"], p);
if ((await p.getCode(newNote)) === "0x") throw new Error(`no code at ${newNote}`);
const nn = new Contract(newNote, ["function owner() view returns (address)", "function controller() view returns (address)"], p);
assert.equal(await nn.owner(), SAFE, "new note owner != main Safe");
assert.equal(await nn.controller(), tripwire.controller, "new note controller mismatch");

const ctl = new Contract(tripwire.controller, ["function guardian(address) view returns (address)", "function isOperator(address,address) view returns (bool)"], p);

// Fixed pricing: esETH entitlement = esEthRate * ETH deposited; STRAT priced at navForPricing * (1 + premium) / STRAT supply.
const rate = BigInt(a.esEthRate ?? 85n * E18 / 100n);
const premium = BigInt(a.premium ?? 40n * E18 / 100n);
const navFloor = BigInt(a["nav-floor"]);
assert(navFloor > 0n && rate <= E18, "fixed pricing needs --nav-floor > 0 and --esEthRate <= 1e18");

const newGuardian = await ctl.guardian(newNote);
if (newGuardian === ZeroAddress) console.warn(`!!! WARN: ${newNote} is not registered on TripwireController (not deployed / placeholder?). addOperator would revert.`);
else assert.equal(newGuardian, SAFE, `guardian(new note) = ${newGuardian}, expected main Safe`);
// Operators to replicate: candidates that are operators on the old note (controller has no enumeration).
const candidates = [...new Set(["0x27F60886045Eb16a2464E055d48508F46D93e306", multisigs["tripwire-operator1"], multisigs["tripwire-operator2"]].map(getAddress))];
const operators = [];
for (const o of candidates) if (await ctl.isOperator(oldNote, o) && !(await ctl.isOperator(newNote, o))) operators.push(o);
console.warn(`old note maxDebt ${await old.maxDebt()} -> 0; new note maxDebt -> ${MAX_DEBT}; CDT supply ${supply}`);

// Old-note esETH allowance reduction. Max future pull per tokenId from each Safe via convert* is
// conversionEntitlementEth (ethOut chunks sum to it; burned/redeemed ids are 0; releaseEncumbrance
// needs expiry, convert needs pre-expiry, so released ids pull no more from encumbered). Summed over
// ALL ids (released included = conservative). Bonding stops at go-live; buffer covers bonds before.
// NB redeemCdtForUsdNotional (post-expiry, ~4.2y) pulls the USD notional in ETH from treasuryManager,
// which can exceed this; re-approve then.
const OLD_ALLOWANCE_BUFFER_PCT = 110n;
const on = new Contract(oldNote, ["function _tokenIdCounter() view returns (uint256)", "function conversionEntitlementEth(uint256) view returns (uint256)"], p);
const nextId = await on._tokenIdCounter();
const ents = await Promise.all(Array.from({ length: Number(nextId) - 1 }, (_, i) => on.conversionEntitlementEth(i + 1)));
const entSum = ents.reduce((s, x) => s + x, 0n);
const OLD_ALLOWANCE = (entSum * OLD_ALLOWANCE_BUFFER_PCT + 99n) / 100n;
assert(OLD_ALLOWANCE >= entSum);
if (OLD_ALLOWANCE === 0n) console.warn("!!! WARN: old-note allowance X rounds to 0");
const esEthC = new Contract(esETH, ["function allowance(address,address) view returns (uint256)"], p);
const curAllow = { encumbered: await esEthC.allowance(ENCUMBERED, oldNote), treasuryManager: await esEthC.allowance(TREASURY_MANAGER, oldNote) };
console.warn(`old note ids 1..${nextId - 1n}: entitlement sum ${entSum}; X = ceil(sum*${OLD_ALLOWANCE_BUFFER_PCT}/100) = ${OLD_ALLOWANCE}; current allowances encumbered ${curAllow.encumbered}, treasuryManager ${curAllow.treasuryManager}`);

const tx = (label, to, contractName, signature, args) => ({ label, to, contractName, signature, args: args.map((x) => (typeof x === "bigint" ? x.toString() : x)) });
const ownerSig = "0x" + SAFE.slice(2).toLowerCase().padStart(64, "0") + "0".repeat(64) + "01"; // approved-hash sig (v=1, r=SAFE)
const viaSafe = (safe, label, to, iface, fn, args) => tx(label, safe, "Safe", "execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)", [to, 0n, new Interface([`function ${iface}`]).encodeFunctionData(fn, args), 0, 0n, 0n, 0n, ZeroAddress, ZeroAddress, ownerSig]);
const N = "EthStrategyConvertibleNote";

const transactions = [
    tx("Grant new note CDT minter", cdt, "CdtToken", "manageMinter(address,bool)", [newNote, true]),
    tx("Grant new note STRAT minter", STRAT, "StratToken", "manageMinter(address,bool)", [newNote, true]),
    tx("Grant new note esETH minter", esETH, "esETH", "addMinter(address)", [newNote]),
    tx("Close bonding on OLD note (maxDebt 0 -> bond() reverts DebtCeilingExceeded; conversions unaffected)", oldNote, N, "setMaxDebt(uint256)", [0n])];
for (const [n, safe] of [["encumbered", ENCUMBERED], ["treasuryManager", TREASURY_MANAGER]]) {
    if (curAllow[n] < OLD_ALLOWANCE) { console.warn(`!!! WARN: ${n} allowance to old note ${curAllow[n]} < X ${OLD_ALLOWANCE}: skipping reduction`); continue; }
    transactions.push(viaSafe(safe, `Reduce esETH approval to OLD note from ${n} Safe to ${OLD_ALLOWANCE}`, esETH, "approve(address,uint256)", "approve", [oldNote, OLD_ALLOWANCE]));
}
for (const o of operators) transactions.push(tx(`Add ${o} as TripwireController operator on new note`, tripwire.controller, "TripwireController", "addOperator(address,address)", [newNote, o]));
transactions.push(
    tx(`Set new note NAV floor price ${navFloor}`, newNote, N, "setNavFloorPrice(uint256)", [navFloor]),
    tx(`Set new note fixed pricing (esEthRate ${rate}, premium ${premium})`, newNote, N, "setConversionPricing(bool,uint256,uint256)", [false, rate, premium]),
);
transactions.push(
    viaSafe(ENCUMBERED, "Approve esETH to new note from encumbered Safe", esETH, "approve(address,uint256)", "approve", [newNote, ENC_APPROVAL]),
    viaSafe(TREASURY_MANAGER, "Approve esETH to new note from treasuryManager Safe", esETH, "approve(address,uint256)", "approve", [newNote, UNENC_APPROVAL]),
    tx(`Open bonding on NEW note: maxDebt ${MAX_DEBT}`, newNote, N, "setMaxDebt(uint256)", [MAX_DEBT]),
);

// self-check
for (const t of transactions) {
    const i = new Interface([`function ${t.signature}`]);
    const name = t.signature.split("(")[0];
    const data = i.encodeFunctionData(name, t.args);
    assert.equal(i.encodeFunctionData(name, i.decodeFunctionData(name, data)), data);
}
const idx = (n) => transactions.findIndex((t) => t.label.includes(n));
const last = transactions.at(-1);
for (const [i, to, s] of [[0, cdt, "manageMinter(address,bool)"], [1, STRAT, "manageMinter(address,bool)"], [2, esETH, "addMinter(address)"]]) {
    assert.equal(transactions[i].to, to); assert.equal(transactions[i].signature, s); assert.equal(transactions[i].args[0], newNote);
}
const close = transactions[3];
assert.equal(close.to, oldNote); assert.equal(close.signature, "setMaxDebt(uint256)"); assert.equal(close.args[0], "0");
assert.equal(transactions.filter((t) => t.to === oldNote).length, 1, "old note gets exactly one tx");
assert.equal(last.to, newNote); assert.equal(last.signature, "setMaxDebt(uint256)"); assert(BigInt(last.args[0]) >= supply);
assert(!transactions.some((t) => t.signature === "setBCF(uint256)"), "no setBCF in fixed mode");
assert(idx("NAV floor") > 0 && idx("NAV floor") + 1 === idx("fixed pricing"), "floor must directly precede fixed pricing");
assert.equal(transactions[idx("NAV floor")].args[0], navFloor.toString());
assert.deepEqual(transactions[idx("fixed pricing")].args, [false, rate.toString(), premium.toString()]);
for (const t of transactions.filter((t) => t.signature.startsWith("addOperator"))) assert.equal(t.args[0], newNote);
const inner = (t) => new Interface(["function approve(address,uint256)"]).parseTransaction({ data: t.args[2] });
for (const [n, safe, amount] of [["encumbered", ENCUMBERED, ENC_APPROVAL], ["treasuryManager", TREASURY_MANAGER, UNENC_APPROVAL]]) {
    const t = transactions[idx(`to new note from ${n}`)];
    assert.equal(t.to, safe); assert.equal(t.args[0], esETH);
    assert.deepEqual([...inner(t).args], [newNote, amount]);
}
transactions.filter((t) => t.label.startsWith("Reduce")).forEach((t, k) => {
    assert.equal(transactions.indexOf(t), 4 + k, "old-note reductions directly follow old-note setMaxDebt(0)");
    assert.equal(t.args[0], esETH);
    const [spender, amt] = inner(t).args;
    assert.equal(spender, oldNote); assert.equal(amt, OLD_ALLOWANCE);
    assert(amt >= entSum && amt <= curAllow[t.to === ENCUMBERED ? "encumbered" : "treasuryManager"]);
});

const out = a.out ?? "script/safe/batches/note-golive.json";
writeFileSync(out, JSON.stringify({
    description: `Convertible note single-batch go-live (replaces the separate smoke-test and cutover batches). NEW note ${newNote} gets CDT/STRAT/esETH minter first. OLD note ${oldNote}: setMaxDebt(0) closes new bonding (only bond() checks maxDebt); convert/convertPartial/redeemCdtForUsdNotional on existing notes keep working. Old note keeps its CDT/STRAT/esETH minter roles and is NOT tripped: conversions burn CDT (burnFrom) and mint STRAT, so revoking would break existing holders. esETH approvals from the encumbered and treasuryManager Safes to the OLD note are reduced to ${OLD_ALLOWANCE} = 110% of outstanding conversion entitlements (${entSum}), enough for all existing positions. NEW note ${newNote}: ${operators.length} tripwire operator(s) copied from old note, navFloor ${navFloor} then fixed pricing (esEthRate ${rate}, stratPremium ${premium}; BCF unused), esETH approvals from encumbered (${ENC_APPROVAL}) and treasuryManager (${UNENC_APPROVAL}) Safes, then maxDebt ${MAX_DEBT} last (CDT supply at generation ${supply}). Deploy the dApp with NEXT_PUBLIC_LONG_BONDS_ADDRESS=${newNote} when this executes: the old note rejects new bonds from then on.`,
    safeAddress: SAFE, chainId: 1, transactions,
}, null, 2) + "\n");
transactions.forEach((t, i) => console.log(`${i + 1}. ${t.label}`));
console.log(out);
let r = spawnSync("node", ["script/safe/export-tx-builder.mjs", out], { stdio: "inherit" });
if (r.status) process.exit(r.status);
r = spawnSync("node", ["script/safe/hash-batch.mjs", out, "--write"], { stdio: "inherit" });
if (r.status) process.exit(r.status);
console.warn(`REMINDER (manual, after execution): set deploymentAddresses.json "convertible-note" = ${newNote} and add "convertible-note-v1" = ${oldNote}.`);
