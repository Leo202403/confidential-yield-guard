import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { keccak256, toHex, type Hex } from 'viem';

import {
  MAX_AMOUNT,
  SCENARIOS,
  UNIT,
  onchainGate,
  toOnchainProfile,
  type OnchainProfile,
} from '@yield-guard/engine';

const ALL_KNOWN = 0x3f;
const DAY = 24 * 60 * 60;
const poolId = (s: string): Hex => keccak256(toHex(s));

function toStruct(p: OnchainProfile, knownMask = ALL_KNOWN) {
  return {
    aprBps: p.aprBps,
    tvlUnits: p.tvlUnits,
    roundTripSlippageBps: Number(p.roundTripSlippageBps),
    runBpsPerYear: p.runBpsPerYear,
    entryExitGasUnits: p.entryExitGasUnits,
    rebalanceGasUnitsPer30d: p.rebalanceGasUnitsPer30d,
    knownMask,
    updatedAt: 0,
  };
}

const stable = SCENARIOS.find((s) => s.id === 'stable-go')!;
const hot = SCENARIOS.find((s) => s.id === 'hot-apr-no-go')!;
const STABLE = toOnchainProfile(stable.market, stable.plan.range);
const HOT = toOnchainProfile(hot.market, hot.plan.range);

void describe('Confidential Yield Guard on the FHEVM cleartext stack', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [curator, alice, bob] = await viem.getWalletClients();

  async function deploy() {
    const token = await viem.deployContract('ConfidentialDemoUSD');
    const gate = await viem.deployContract('ConfidentialYieldGate', [token.address, curator.account.address, DAY]);
    await gate.write.setPoolProfile([poolId('stable'), toStruct(STABLE)]);
    await gate.write.setPoolProfile([poolId('hot'), toStruct(HOT)]);
    return { token, gate };
  }

  type Deployed = Awaited<ReturnType<typeof deploy>>;

  async function fund(token: Deployed['token'], who: typeof alice, units: bigint) {
    const enc = await fhevm.helpers.encryptUint64({
      value: units,
      contractAddress: token.address,
      userAddress: who.account.address,
    });
    await token.write.faucet([enc.externalEuint64, enc.inputProof], { account: who.account });
  }

  async function balance(token: Deployed['token'], who: typeof alice): Promise<bigint> {
    const h = await token.read.confidentialBalanceOf([who.account.address]);
    return fhevm.helpers.decryptUint64({ euint64: h, contractAddress: token.address, userAddress: who.account.address });
  }

  async function approveGate(d: Deployed, who: typeof alice) {
    const now = BigInt(await networkHelpers.time.latest());
    await d.token.write.setOperator([d.gate.address, Number(now + 3600n)], { account: who.account });
  }

  async function submit(d: Deployed, who: typeof alice, id: string, amount: bigint, minProfit: bigint, days: number) {
    const enc = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: amount },
        { type: 'euint64', value: minProfit },
      ],
      contractAddress: d.gate.address,
      userAddress: who.account.address,
    });
    const [hAmount, hMin] = enc.encryptedValues as unknown as [Hex, Hex];
    return d.gate.write.submitIntent([poolId(id), hAmount, hMin, enc.inputProof, days], { account: who.account });
  }

  async function decision(d: Deployed, who: typeof alice) {
    const pass = await fhevm.helpers.decryptBool({
      ebool: await d.gate.read.lastDecision([who.account.address]),
      contractAddress: d.gate.address,
      userAddress: who.account.address,
    });
    const moved = await fhevm.helpers.decryptUint64({
      euint64: await d.gate.read.lastMoved([who.account.address]),
      contractAddress: d.gate.address,
      userAddress: who.account.address,
    });
    return { pass, moved };
  }

  void it('engine and contract agree on every bound constant', async function () {
    const { gate } = await deploy();
    assert.equal(await gate.read.MAX_AMOUNT(), MAX_AMOUNT);
    assert.equal(await gate.read.ALL_KNOWN(), ALL_KNOWN);
  });

  void describe('fail-closed pool profiles', function () {
    void it('unknown pool reverts', async function () {
      const d = await deploy();
      await viem.assertions.revertWithCustomError(d.gate.read.usableProfile([poolId('nope')]), d.gate, 'UnknownPool');
    });

    void it('profile with an unattested field (e.g. gas) reverts instead of using 0', async function () {
      const d = await deploy();
      const mask = ALL_KNOWN & ~(1 << 4); // F_ENTRY_EXIT_GAS missing
      await d.gate.write.setPoolProfile([poolId('partial'), toStruct({ ...STABLE, entryExitGasUnits: 0n }, mask)]);
      await viem.assertions.revertWithCustomError(
        d.gate.read.usableProfile([poolId('partial')]),
        d.gate,
        'ProfileIncomplete',
      );
      await fund(d.token, alice, 1_000n * UNIT);
      await approveGate(d, alice);
      await viem.assertions.revertWithCustomError(
        submit(d, alice, 'partial', 100n * UNIT, 0n, 30),
        d.gate,
        'ProfileIncomplete',
      );
    });

    void it('stale profile reverts after maxProfileAge', async function () {
      const d = await deploy();
      await networkHelpers.time.increase(DAY + 1);
      await viem.assertions.revertWithCustomError(d.gate.read.usableProfile([poolId('stable')]), d.gate, 'ProfileStale');
    });

    void it('zero TVL and out-of-bounds fields are rejected on write; only the curator can write', async function () {
      const d = await deploy();
      await viem.assertions.revertWithCustomError(
        d.gate.write.setPoolProfile([poolId('z'), toStruct({ ...STABLE, tvlUnits: 0n })]),
        d.gate,
        'ProfileOutOfBounds',
      );
      await viem.assertions.revertWithCustomError(
        d.gate.write.setPoolProfile([poolId('z'), toStruct({ ...STABLE, aprBps: 1_000_001n })]),
        d.gate,
        'ProfileOutOfBounds',
      );
      await viem.assertions.revertWithCustomError(
        d.gate.write.setPoolProfile([poolId('z'), toStruct(STABLE)], { account: alice.account }),
        d.gate,
        'NotCurator',
      );
    });

    void it('constructor rejects zero token/curator and a zero maxProfileAge; curator cannot be zeroed', async function () {
      const zero = '0x0000000000000000000000000000000000000000';
      const d = await deploy();
      await viem.assertions.revertWithCustomError(
        viem.deployContract('ConfidentialYieldGate', [zero, curator.account.address, DAY]),
        d.gate,
        'ZeroAddress',
      );
      await viem.assertions.revertWithCustomError(
        viem.deployContract('ConfidentialYieldGate', [d.token.address, zero, DAY]),
        d.gate,
        'ZeroAddress',
      );
      await viem.assertions.revertWithCustomError(
        viem.deployContract('ConfidentialYieldGate', [d.token.address, curator.account.address, 0]),
        d.gate,
        'BadMaxProfileAge',
      );
      await viem.assertions.revertWithCustomError(d.gate.write.setCurator([zero]), d.gate, 'ZeroAddress');
    });

    void it('horizon 0 and > 3650 days revert', async function () {
      const d = await deploy();
      await viem.assertions.revertWithCustomError(submit(d, alice, 'stable', 1n, 0n, 0), d.gate, 'BadHorizon');
      await viem.assertions.revertWithCustomError(submit(d, alice, 'stable', 1n, 0n, 3651), d.gate, 'BadHorizon');
    });
  });

  void describe('encrypted net-EV gate', function () {
    void it('GO: positive net EV above the private threshold moves the encrypted amount', async function () {
      const d = await deploy();
      await fund(d.token, alice, 50_000n * UNIT);
      await approveGate(d, alice);
      await submit(d, alice, 'stable', 25_000n * UNIT, 150n * UNIT, 90);

      assert.deepEqual(await decision(d, alice), { pass: true, moved: 25_000n * UNIT });
      assert.equal(await balance(d.token, alice), 25_000n * UNIT);
      const pos = await fhevm.helpers.decryptUint64({
        euint64: await d.gate.read.positionOf([alice.account.address, poolId('stable')]),
        contractAddress: d.gate.address,
        userAddress: alice.account.address,
      });
      assert.equal(pos, 25_000n * UNIT);
    });

    void it('NO_GO: negative expectancy moves an encrypted 0 and leaves the balance untouched', async function () {
      const d = await deploy();
      await fund(d.token, alice, 50_000n * UNIT);
      await approveGate(d, alice);
      await submit(d, alice, 'hot', 40_000n * UNIT, 100n * UNIT, 30);

      assert.deepEqual(await decision(d, alice), { pass: false, moved: 0n });
      assert.equal(await balance(d.token, alice), 50_000n * UNIT);
    });

    void it('NO_GO: positive EV but below the private threshold', async function () {
      const d = await deploy();
      await fund(d.token, alice, 50_000n * UNIT);
      await approveGate(d, alice);
      // stable pool nets ≈ 571 USD on 25k over 90d; a 1,000 USD threshold must fail
      await submit(d, alice, 'stable', 25_000n * UNIT, 1_000n * UNIT, 90);
      assert.deepEqual(await decision(d, alice), { pass: false, moved: 0n });
    });

    void it('gate passes but balance is short: encrypted 0 moves (no partial leak, no revert)', async function () {
      const d = await deploy();
      await fund(d.token, alice, 10_000n * UNIT);
      await approveGate(d, alice);
      await submit(d, alice, 'stable', 25_000n * UNIT, 150n * UNIT, 90);
      assert.deepEqual(await decision(d, alice), { pass: true, moved: 0n });
      assert.equal(await balance(d.token, alice), 10_000n * UNIT);
    });

    void it('wrap guard: amount 0 and amount > 2^44 fail the gate', async function () {
      const d = await deploy();
      await approveGate(d, alice);
      await submit(d, alice, 'stable', 0n, 0n, 90);
      assert.equal((await decision(d, alice)).pass, false);
      await submit(d, alice, 'stable', MAX_AMOUNT + 1n, 0n, 90);
      assert.equal((await decision(d, alice)).pass, false);
      await submit(d, alice, 'stable', 1_000n * UNIT, MAX_AMOUNT + 1n, 90);
      assert.equal((await decision(d, alice)).pass, false);
    });

    void it('without operator approval the token refuses (no silent pull)', async function () {
      const d = await deploy();
      await fund(d.token, alice, 1_000n * UNIT);
      await viem.assertions.revertWithCustomError(
        submit(d, alice, 'stable', 100n * UNIT, 0n, 90),
        d.token,
        'UnauthorizedSpender',
      );
    });

    void it('withdraw: over-withdrawal moves 0, exact withdrawal restores the balance', async function () {
      const d = await deploy();
      await fund(d.token, alice, 30_000n * UNIT);
      await approveGate(d, alice);
      await submit(d, alice, 'stable', 25_000n * UNIT, 150n * UNIT, 90);

      const over = await fhevm.helpers.encryptUint64({
        value: 25_001n * UNIT,
        contractAddress: d.gate.address,
        userAddress: alice.account.address,
      });
      await d.gate.write.withdraw([poolId('stable'), over.externalEuint64, over.inputProof], { account: alice.account });
      assert.equal(await balance(d.token, alice), 5_000n * UNIT);

      const exact = await fhevm.helpers.encryptUint64({
        value: 25_000n * UNIT,
        contractAddress: d.gate.address,
        userAddress: alice.account.address,
      });
      await d.gate.write.withdraw([poolId('stable'), exact.externalEuint64, exact.inputProof], { account: alice.account });
      assert.equal(await balance(d.token, alice), 30_000n * UNIT);
    });
  });

  void describe('privacy', function () {
    void it('another user cannot decrypt Alice’s decision, amount or position', async function () {
      const d = await deploy();
      await fund(d.token, alice, 50_000n * UNIT);
      await approveGate(d, alice);
      await submit(d, alice, 'stable', 25_000n * UNIT, 150n * UNIT, 90);
      const handle = await d.gate.read.lastDecision([alice.account.address]);
      await assert.rejects(
        fhevm.helpers.decryptBool({ ebool: handle, contractAddress: d.gate.address, userAddress: bob.account.address }),
      );
      const pos = await d.gate.read.positionOf([alice.account.address, poolId('stable')]);
      await assert.rejects(
        fhevm.helpers.decryptUint64({ euint64: pos, contractAddress: d.gate.address, userAddress: bob.account.address }),
      );
    });

    void it('public footprint of a passing and a failing intent is identical (no amount, no verdict), in either order', async function () {
      const publicClient = await viem.getPublicClient();
      const shape = (logs: { address: string; topics: readonly string[]; data: string }[]) =>
        logs.map((l) => `${l.address.toLowerCase()}:${l.topics[0]}:${l.topics.length}:${(l.data.length - 2) / 2}`);

      for (const order of ['pass-first', 'fail-first'] as const) {
        const d = await deploy();
        for (const who of [curator, alice, bob]) {
          await fund(d.token, who, 50_000n * UNIT);
          await approveGate(d, who);
        }
        // Warm-up: the very first transfer into the vault encrypts its zero balance once
        // (FHEVM TrivialEncrypt of an uninitialised handle). That is order-dependent, not value-dependent.
        await submit(d, curator, 'stable', 1n * UNIT, 0n, 90);

        const runPass = () => submit(d, alice, 'stable', 25_000n * UNIT, 150n * UNIT, 90);
        const runFail = () => submit(d, bob, 'stable', 25_000n * UNIT, 5_000n * UNIT, 90);
        const [txPass, txFail] =
          order === 'pass-first' ? [await runPass(), await runFail()] : (([b, a]) => [a, b])([await runFail(), await runPass()]);
        const rPass = await publicClient.getTransactionReceipt({ hash: txPass });
        const rFail = await publicClient.getTransactionReceipt({ hash: txFail });

        assert.equal((await decision(d, alice)).pass, true);
        assert.equal((await decision(d, bob)).pass, false);
        // Same contracts, same event signatures, same topic counts, same data sizes, same order.
        assert.deepEqual(shape(rPass.logs), shape(rFail.logs), order);
        console.log(`      [${order}] logs: ${rPass.logs.length} vs ${rFail.logs.length}; gas: pass ${rPass.gasUsed}, fail ${rFail.gasUsed} (cleartext mock)`);
      }

      const d = await deploy();
      const events = await publicClient.getContractEvents({ address: d.gate.address, abi: d.gate.abi, eventName: 'IntentSubmitted', fromBlock: 0n });
      for (const e of events) assert.deepEqual(Object.keys(e.args).sort(), ['horizonDays', 'intentId', 'poolId', 'user']);
    });
  });

  void describe('parity: contract == engine BigInt mirror on random inputs', function () {
    void it('16 random intents decide identically on chain and in TypeScript', async function () {
      const d = await deploy();
      await fund(d.token, alice, 100_000n * UNIT);
      await approveGate(d, alice);
      // deterministic PRNG so failures are reproducible
      let seed = 0x5eed1234;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      let passes = 0;
      for (let i = 0; i < 16; i++) {
        const [id, prof] = rnd(2) === 0 ? (['stable', STABLE] as const) : (['hot', HOT] as const);
        const amount = BigInt(1 + rnd(60_000)) * UNIT;
        const minProfit = BigInt(rnd(1_500)) * UNIT;
        const days = 1 + rnd(400);
        await approveGate(d, alice);
        await submit(d, alice, id, amount, minProfit, days);
        const { pass } = await decision(d, alice);
        const expected = onchainGate(prof, days, amount, minProfit);
        assert.equal(pass, expected, `case ${i}: pool=${id} A=${amount} M=${minProfit} D=${days}`);
        if (pass) passes++;
      }
      assert.ok(passes > 0 && passes < 16, `random cases should cover both outcomes (passes=${passes})`);
    });
  });
});
