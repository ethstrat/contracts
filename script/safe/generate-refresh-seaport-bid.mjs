#!/usr/bin/env node
// Refresh the CDT buyback: validate a NEW Seaport bid (offer USDS for CDT, PARTIAL_OPEN) from the redemption Safe.
// Seaport orders are immutable, so "refresh" = new startTime/endTime/salt. Main-Safe batch: each tx is a nested
// redemptionSafe.execTransaction with an approved-hash sig (main Safe is its sole owner, threshold 1), same as
// generate-golive-liquidity.mjs. Nonce = main Safe on-chain nonce at run time.
// Usage: node --env-file=.env script/safe/generate-refresh-seaport-bid.mjs
//   [--usds <wei>]     default: unfilled remainder of the old order (offer * (1 - filled)), floored to the 1e9 grid
//   [--price <USD>]    USD per CDT, default 0.70
//   [--end <unix>]     endTime, default 1806537599 = 2027-03-31 23:59:59 UTC (end of Q1 2027)
//   [--days <n>]       endTime = start + n days (overrides --end)
//   [--no-expiry]      endTime = 2^256-1 (overrides --end/--days)
//   [--start <unix>]   default: latest block time rounded up to the next full hour
//   [--cancel-old]     also Seaport.cancel the old order (it is expired, so optional)
//   [--nonce <n>]      main Safe nonce for the hashes, default on-chain nonce (use go-live nonce + 1 to queue after it)
// Writes batches/refresh-seaport-bid.json (+ .tx-builder.json) and refresh-seaport-bid.seaport-order.json.
// Imported (e.g. to append into another main-Safe batch): runs with defaults, writes nothing, exports
// { transactions, order, orderHash, counter, ask, SEAPORT }.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { Interface, JsonRpcProvider, Contract, ZeroAddress, ZeroHash, MaxUint256, parseUnits, formatUnits } from "ethers";
import { computeHashes, printHashes } from "./lib/safe-hash.mjs";

const isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
const { values: a } = parseArgs({
    args: isMain ? undefined : [],
    options: {
        usds: { type: "string" }, price: { type: "string", default: "0.70" }, days: { type: "string" }, end: { type: "string", default: "1806537599" },
        "no-expiry": { type: "boolean" }, start: { type: "string" }, "cancel-old": { type: "boolean" }, nonce: { type: "string" },
    },
});
if (!process.env.RPC_URL) throw new Error("set RPC_URL (node --env-file=.env)");
const provider = new JsonRpcProvider(process.env.RPC_URL);

const ROOT = "script/deployments/1/config/";
const J = (f) => JSON.parse(readFileSync(f, "utf8"));
const dep = J(ROOT + "deploymentAddresses.json"), ext = J(ROOT + "externalAddresses.json"), { multisigs } = J(ROOT + "internalAddresses.json").protocol;
export const SEAPORT = ext.opensea.seaport;
const SAFE = multisigs.main, RED = multisigs.redemption, CDT = dep.cdt, USDS = ext["sky-money"].USDS;
const OLD = J("script/safe/batches/golive-monday.seaport-order.json");
const GRID = 10n ** 9n; // partial-fill grid: offer and ask are multiples, so any n/1e9 fill is exact

const OC = "(address offerer,address zone,(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount)[] offer,(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount,address recipient)[] consideration,uint8 orderType,uint256 startTime,uint256 endTime,bytes32 zoneHash,uint256 salt,bytes32 conduitKey,uint256 counter)";
const seaport = new Contract(SEAPORT, [
    "function getCounter(address) view returns (uint256)",
    `function getOrderHash(${OC}) view returns (bytes32)`,
    "function getOrderStatus(bytes32) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
], provider);
const usdsC = new Contract(USDS, ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"], provider);
const safeC = new Contract(RED, ["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"], provider);

// ---- PREFLIGHT ----
assert.deepEqual([...(await safeC.getOwners())], [SAFE], "redemption Safe owners != [main Safe]");
assert.equal(await safeC.getThreshold(), 1n, "redemption Safe threshold != 1");
const now = BigInt((await provider.getBlock("latest")).timestamp);
export const counter = await seaport.getCounter(RED);
const oldC = OLD.components;
const oldOffer = BigInt(oldC.offer[0].startAmount);
const st = await seaport.getOrderStatus(OLD.orderHash);
const oldRemaining = st.totalSize === 0n ? oldOffer : oldOffer - (oldOffer * st.totalFilled) / st.totalSize;
const balance = await usdsC.balanceOf(RED), allowance = await usdsC.allowance(RED, SEAPORT);
const oldExpired = BigInt(oldC.endTime) <= now;
console.log(`old order ${OLD.orderHash}: validated ${st.isValidated}, cancelled ${st.isCancelled}, filled ${st.totalFilled}/${st.totalSize}, endTime ${new Date(Number(oldC.endTime) * 1000).toISOString()} (${oldExpired ? "expired" : "LIVE"})`);
console.log(`old order remaining: ${formatUnits(oldRemaining, 18)} USDS (${oldRemaining})`);
if (!oldExpired && !a["cancel-old"]) console.warn("WARN: old order is still live and not cancelled; both orders share the USDS allowance");

// ---- NEW ORDER ----
const usds = a.usds !== undefined ? BigInt(a.usds) : (oldRemaining / GRID) * GRID; // default floored to grid
assert.ok(usds > 0n && usds % GRID === 0n, `--usds ${usds} must be > 0 and a multiple of ${GRID}`);
const priceWei = parseUnits(a.price, 18); // USD per CDT, 18 dp
assert.ok(priceWei > 0n, "--price must be > 0");
// ceil to grid (same as the old order: 150000/0.7 -> 214285.714285715): bidder never pays above --price
export const ask = ((usds * 10n ** 18n + priceWei - 1n) / priceWei + GRID - 1n) / GRID * GRID;
assert.ok((ask * priceWei) / 10n ** 18n >= usds && ((ask - GRID) * priceWei) / 10n ** 18n < usds, "price*CDT != usds within one grid step");
const start = a.start !== undefined ? BigInt(a.start) : ((now / 3600n) + 1n) * 3600n;
const end = a["no-expiry"] ? MaxUint256 : a.days !== undefined ? start + BigInt(a.days) * 86400n : BigInt(a.end);
assert.ok(start > now, `start ${start} <= now ${now}`);
assert.ok(end > start, `end ${end} <= start ${start}`);
assert.ok(usds <= balance, `redemption Safe USDS balance ${balance} < offered ${usds}`);

export const order = {
    offerer: RED, zone: ZeroAddress,
    offer: [{ itemType: 1, token: USDS, identifierOrCriteria: 0n, startAmount: usds, endAmount: usds }],
    consideration: [{ itemType: 1, token: CDT, identifierOrCriteria: 0n, startAmount: ask, endAmount: ask, recipient: RED }],
    orderType: 1, // PARTIAL_OPEN
    startTime: start, endTime: end, zoneHash: ZeroHash, salt: BigInt("0x" + randomBytes(32).toString("hex")), conduitKey: ZeroHash,
};
export const orderHash = await seaport.getOrderHash({ ...order, counter });
const tuple = (o, last) => [o.offerer, o.zone, o.offer.map(Object.values), o.consideration.map(Object.values), o.orderType, o.startTime, o.endTime, o.zoneHash, o.salt, o.conduitKey, last];
const fmtT = (t) => (t === MaxUint256 ? "never (2^256-1)" : new Date(Number(t) * 1000).toISOString());

// ---- TRANSACTIONS ----
const ownerSig = "0x" + SAFE.slice(2).toLowerCase().padStart(64, "0") + "0".repeat(64) + "01"; // approved-hash (v=1, r=main Safe)
const str = (x) => (typeof x === "bigint" ? x.toString() : Array.isArray(x) ? x.map(str) : x);
const via = (label, to, signature, args) => {
    const data = new Interface([`function ${signature}`]).encodeFunctionData(signature.split("(")[0], args);
    return { label: `redemption Safe: ${label}`, to: RED, contractName: "Safe", signature: "execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)", args: str([to, 0n, data, 0, 0n, 0n, 0n, ZeroAddress, ZeroAddress, ownerSig]) };
};
const ITEMS = "(uint8,address,uint256,uint256,uint256)[],(uint8,address,uint256,uint256,uint256,address)[],uint8,uint256,uint256,bytes32,uint256,bytes32,uint256";
export const transactions = [];
if (a["cancel-old"]) {
    const o = { ...oldC, offer: oldC.offer.map((i) => ({ ...i })), consideration: oldC.consideration.map((i) => ({ ...i })) };
    transactions.push(via(`Seaport.cancel old order ${OLD.orderHash}`, SEAPORT, `cancel((address,address,${ITEMS})[])`, [[tuple(o, oldC.counter)]]));
}
if (allowance < usds) transactions.push(via(`USDS.approve(Seaport, ${formatUnits(usds, 18)})`, USDS, "approve(address,uint256)", [SEAPORT, usds]));
transactions.push(via(`Seaport.validate order ${orderHash} (offer ${formatUnits(usds, 18)} USDS for ${formatUnits(ask, 18)} CDT at $${a.price}, PARTIAL_OPEN, ${start}-${end})`, SEAPORT, `validate(((address,address,${ITEMS}),bytes)[])`, [[[tuple(order, 1n), "0x"]]]));
for (const t of transactions) { // calldata round-trip
    const i = new Interface([`function ${t.signature}`]), n = t.signature.split("(")[0], d = i.encodeFunctionData(n, t.args);
    assert.equal(i.encodeFunctionData(n, i.decodeFunctionData(n, d)), d);
}

if (isMain) {
    const out = "script/safe/batches/refresh-seaport-bid.json";
    const orderFile = out.replace(/\.json$/, ".seaport-order.json");
    const batch = {
        description: `Refresh CDT buyback: validate a new Seaport bid from the redemption Safe, offer ${formatUnits(usds, 18)} USDS for ${formatUnits(ask, 18)} CDT ($${a.price}/CDT), PARTIAL_OPEN, ${fmtT(start)} to ${fmtT(end)}`
            + (allowance < usds ? `, approve Seaport for ${formatUnits(usds, 18)} USDS` : "") + (a["cancel-old"] ? `, cancel old order ${OLD.orderHash}` : "")
            + `. Seaport order for sellers: ${orderFile} (orderHash ${orderHash}).`
            + (a.nonce !== undefined ? ` Main Safe nonce ${a.nonce}: execute only AFTER the go-live batch (nonce ${BigInt(a.nonce) - 1n}); if go-live is regenerated at another nonce, rerun this with --nonce <go-live nonce + 1>.` : ""),
        safeAddress: SAFE, chainId: 1, transactions,
    };
    batch.hashes = await computeHashes(batch, { rpcUrl: process.env.RPC_URL, nonce: a.nonce === undefined ? undefined : BigInt(a.nonce) });
    writeFileSync(out, JSON.stringify(batch, null, 2) + "\n");
    writeFileSync(orderFile, JSON.stringify({ orderHash, seaport: SEAPORT, fill: "fulfillAdvancedOrder with denominator 1000000000", components: { ...order, counter } }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");

    console.log(`new order ${orderHash}: offer ${formatUnits(usds, 18)} USDS (${usds}) for ${formatUnits(ask, 18)} CDT (${ask}) at $${a.price}, counter ${counter}`);
    console.log(`window: ${fmtT(start)} -> ${fmtT(end)}`);
    console.log(`redemption Safe USDS balance ${formatUnits(balance, 18)} (${balance >= usds ? "OK" : "INSUFFICIENT"}), allowance ${formatUnits(allowance, 18)} (${allowance >= usds ? "OK, no approve" : "approve added"})`);
    transactions.forEach((t, i) => console.log(`${i + 1}. ${t.label}`));
    console.log(`wrote ${out} and ${orderFile}`);
    printHashes(batch.hashes);
    const r = spawnSync("node", ["script/safe/export-tx-builder.mjs", out], { stdio: "inherit" });
    if (r.status) process.exit(r.status);
}
