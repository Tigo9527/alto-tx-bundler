/**
 * Script to send multiple user operations concurrently to trigger the bundler
 * to pack more than one user op into a single bundle transaction.
 *
 * Usage (from repo root):
 *   pnpm tsx test/e2e/send-multiple-user-ops.ts [options]
 *
 * Options:
 *   --rpc-url       <url>   Chain RPC URL (standard eth JSON-RPC) (default: http://127.0.0.1:8545)
 *   --alto-rpc      <url>   Alto bundler RPC URL                  (default: http://127.0.0.1:4337)
 *   --funder-key    <hex>   Private key of a funded EOA used to top-up smart accounts
 *                           (default: Anvil dev account #0)
 *   --fund-amount   <eth>   ETH to send to each unfunded account  (default: 0.1)
 *   --count         <n>     Number of user ops to send concurrently (default: 3)
 *   --fail-count    <n>     Additionally send this many ops that will fail (default: 0)
 *                           Each "fail" op reuses an existing account and sends a second
 *                           UserOp (nonce key=1) that sends 90% of balance — the first
 *                           op (key=0) already exhausted the ETH by the time the bundle
 *                           executes, so key=1 reverts → success: false.
 *   --ep-version    <ver>   EntryPoint version: 0.6 | 0.7 | 0.8 | 0.9 (default: 0.7)
 *   --accounts-file <path>  JSON file used to persist / reuse generated private keys
 *                           (default: .accounts-cache.json next to this script)
 *
 * Account caching:
 *   On the first run the script generates `count` fresh key pairs, writes them to
 *   --accounts-file, and funds every account via a standard eth_sendTransaction from
 *   the --funder-key EOA.  On subsequent runs the cached keys are reused and funding
 *   is skipped when the balance is already sufficient.
 *   Delete (or move) the cache file to start fresh.
 *
 * Prerequisites:
 *   - A chain RPC at --rpc-url with ERC-4337 contracts deployed
 *   - A funded EOA whose private key is --funder-key
 *   - Alto bundler running at --alto-rpc with `enable-debug-endpoints: true`
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createSmartAccountClient } from "permissionless"
import { toSimpleSmartAccount } from "permissionless/accounts"
import { createPimlicoClient } from "permissionless/clients/pimlico"
import {
    http,
    type Address,
    type Chain,
    type Hex,
    createPublicClient,
    createWalletClient,
    encodeFunctionData,
    erc20Abi,
    parseEther
} from "viem"
import type { EntryPointVersion } from "viem/account-abstraction"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"

const __dirname = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// Static configuration
// ---------------------------------------------------------------------------

const ENTRY_POINT_ADDRESSES: Record<string, Address> = {
    "0.6": "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
    "0.7": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "0.8": "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    "0.9": "0x433709009b8330fda32311df1c2afa402ed8d009"
}

const SIMPLE_ACCOUNT_FACTORY_ADDRESSES: Record<string, Address> = {
    "0.6": "0x9406Cc6185a346906296840746125a0E44976454",
    "0.7": "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
    "0.8": "0x13E9ed32155810FDbd067D4522C492D6f68E5944",
    "0.9": "0xf4a7018fdbf22804526ec4b77dce4f9b0d27a395"
}

// Well-known Anvil dev account #0 – safe default for local networks
const ANVIL_DEV_KEY =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

// Arbitrary recipient for the test calls
const TO_ADDRESS: Address = "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5"

const TOKEN_CONTRACT: Address = "0x1eb25d1f19adaf8cb75a17677aea5167705deb8a"
const MINT_AMOUNT = BigInt(0) * BigInt(1e18) // 0 tokens (adjust as needed)

const ERC721_CONTRACT: Address = "0x2132c0943566a29bc6aa4460fca8f3b9e5ab80fa"

const erc721SafeMintAbi = [
    {
        name: "safeMint",
        type: "function",
        stateMutability: "nonpayable",
        inputs: [{ name: "to", type: "address" }],
        outputs: []
    }
] as const

function erc721Calls(to: Address) {
    return [
        {
            to: ERC721_CONTRACT,
            value: 0n,
            data: encodeFunctionData({
                abi: erc721SafeMintAbi,
                functionName: "safeMint",
                args: [to]
            })
        }
    ]
}

function erc20Calls(account: Address, recipient: Address) {
    return [
        {
            to: TOKEN_CONTRACT,
            value: 0n,
            data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [account, MINT_AMOUNT]
            })
        },
        {
            to: TOKEN_CONTRACT,
            value: 0n,
            data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "transfer",
                args: [recipient, MINT_AMOUNT]
            })
        }
    ]
}

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

function getArg(flag: string, fallback: string): string {
    const args = process.argv.slice(2)
    const idx = args.indexOf(flag)
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback
}

// ---------------------------------------------------------------------------
// Account cache (persist private keys across runs)
// ---------------------------------------------------------------------------

type AccountCache = { epVersion: string; privateKeys: Hex[] }

function loadAccountCache(filePath: string, epVersion: string): Hex[] | null {
    if (!existsSync(filePath)) return null
    try {
        const cache: AccountCache = JSON.parse(readFileSync(filePath, "utf8"))
        if (cache.epVersion === epVersion && cache.privateKeys.length > 0) {
            return cache.privateKeys
        }
    } catch {
        // corrupt / incompatible file – will be regenerated below
    }
    return null
}

function saveAccountCache(
    filePath: string,
    epVersion: string,
    privateKeys: Hex[]
) {
    writeFileSync(
        filePath,
        JSON.stringify({ epVersion, privateKeys } satisfies AccountCache, null, 2),
        "utf8"
    )
}

// ---------------------------------------------------------------------------
// Bundler debug RPC helpers
// ---------------------------------------------------------------------------

async function setBundlingMode(altoRpc: string, mode: "auto" | "manual") {
    const res = await fetch(altoRpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            method: "debug_bundler_setBundlingMode",
            params: [mode],
            id: 1
        })
    })
    const json = await res.json()
    if (json.error) {
        throw new Error(
            `setBundlingMode failed: ${JSON.stringify(json.error)}`
        )
    }
    console.log(`[bundler] bundling mode → ${mode}`)
}

async function sendBundleNow(altoRpc: string) {
    const res = await fetch(altoRpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            method: "debug_bundler_sendBundleNow",
            params: [],
            id: 1
        })
    })
    const json = await res.json()
    if (json.error) {
        throw new Error(`sendBundleNow failed: ${JSON.stringify(json.error)}`)
    }
    console.log("[bundler] sendBundleNow triggered")
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    const rpcUrl = getArg("--rpc-url", "http://127.0.0.1:8545")
    const altoRpc = getArg("--alto-rpc", "http://127.0.0.1:4337")
    const funderKey = getArg("--funder-key", ANVIL_DEV_KEY) as Hex
    const fundAmount = getArg("--fund-amount", "0.1")
    const count = Number(getArg("--count", "3"))
    const failCount = Number(getArg("--fail-count", "0"))
    if (failCount > count) {
        throw new Error(`--fail-count (${failCount}) cannot exceed --count (${count})`)
    }
    const epVersion = getArg("--ep-version", "0.7") as EntryPointVersion
    const accountsFile = resolve(
        __dirname,
        getArg("--accounts-file", ".accounts-cache.json")
    )

    const entryPoint = ENTRY_POINT_ADDRESSES[epVersion]
    const factoryAddress = SIMPLE_ACCOUNT_FACTORY_ADDRESSES[epVersion]

    if (!entryPoint || !factoryAddress) {
        throw new Error(`Unsupported entrypoint version: ${epVersion}`)
    }

    console.log("\n===== send-multiple-user-ops =====")
    console.log(`  rpc URL       : ${rpcUrl}`)
    console.log(`  alto RPC      : ${altoRpc}`)
    console.log(`  EP version    : ${epVersion}  (${entryPoint})`)
    console.log(`  user ops      : ${count} regular + ${failCount} fail (total ${count + failCount})`)
    console.log(`  fund amount   : ${fundAmount} ETH each`)
    console.log(`  accounts file : ${accountsFile}`)
    console.log("==================================\n")

    // Resolve the actual chain id via eth_chainId and build a chain object so
    // wallet-client signing works on any network, not just chainId 31337
    const publicClient = createPublicClient({
        chain: foundry,
        transport: http(rpcUrl),
        pollingInterval: 100
    })
    const chainId = await publicClient.getChainId()
    const chain: Chain = { ...foundry, id: chainId }

    const funderAccount = privateKeyToAccount(funderKey)
    const walletClient = createWalletClient({
        account: funderAccount,
        chain,
        transport: http(rpcUrl)
    })

    const pimlicoClient = createPimlicoClient({
        chain,
        entryPoint: { address: entryPoint, version: epVersion },
        transport: http(altoRpc)
    })

    // Switch to manual bundling so all ops queue up before we trigger the bundle
    await setBundlingMode(altoRpc, "manual")

    // -----------------------------------------------------------------------
    // Resolve private keys (cached or freshly generated)
    // -----------------------------------------------------------------------
    const cached = loadAccountCache(accountsFile, epVersion)
    let privateKeys: Hex[]

    if (cached && cached.length >= count) {
        privateKeys = cached.slice(0, count)
        console.log(
            `[accounts] reusing ${privateKeys.length} cached keys from ${accountsFile}`
        )
    } else {
        // Generate enough new keys to cover `count`, preserving any existing ones
        const existing = cached ?? []
        const needed = count - existing.length
        privateKeys = [
            ...existing,
            ...Array.from({ length: needed }, () => generatePrivateKey())
        ]
        saveAccountCache(accountsFile, epVersion, privateKeys)
        console.log(
            `[accounts] generated ${needed} new key(s) → saved to ${accountsFile}`
        )
    }

    // -----------------------------------------------------------------------
    // Resolve smart account addresses in parallel (read-only, safe to parallelize)
    // -----------------------------------------------------------------------
    console.log(`\n[setup] preparing ${count} smart account clients …`)

    const fundValue = parseEther(fundAmount)

    const accounts = await Promise.all(
        privateKeys.map((privateKey) =>
            toSimpleSmartAccount({
                client: createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 100 }),
                entryPoint: { address: entryPoint, version: epVersion },
                factoryAddress,
                owner: privateKeyToAccount(privateKey)
            })
        )
    )

    // Fund sequentially to avoid nonce collisions on the funder EOA
    for (let i = 0; i < accounts.length; i++) {
        const balance = await publicClient.getBalance({ address: accounts[i].address })
        if (balance < fundValue) {
            const txHash = await walletClient.sendTransaction({
                to: accounts[i].address,
                value: fundValue
            })
            await publicClient.waitForTransactionReceipt({ hash: txHash })
            console.log(`  [${i + 1}] ${accounts[i].address}  funded +${fundAmount} ETH`)
        } else {
            console.log(`  [${i + 1}] ${accounts[i].address}  already funded`)
        }
    }

    const smartAccountClients = accounts.map((account) =>
        createSmartAccountClient({
            pollingInterval: 100,
            account,
            chain,
            bundlerTransport: http(altoRpc),
            userOperation: {
                estimateFeesPerGas: async () =>
                    (await pimlicoClient.getUserOperationGasPrice()).fast
            }
        })
    )

    // -----------------------------------------------------------------------
    // Submit all user ops concurrently — collect hashes, don't wait for mining
    // -----------------------------------------------------------------------
    console.log(`\n[send] submitting ${count} regular + ${failCount} fail ops …`)

    type OpEntry = { hash: `0x${string}`; shouldFail: boolean }

    // Regular ops: each account sends one UserOp with ETH transfer + ERC20 calls
    const regularOpPromises: Promise<OpEntry>[] = smartAccountClients.map(
        async (client, i) => {
            const accountAddress = accounts[i].address
            const hash = await client.sendUserOperation({
                calls: [
                    // Send most of the balance (0.09 ETH) so the parallel fail op can't
                    { to: TO_ADDRESS, value: parseEther("0.09"), data: "0x" as `0x${string}` },
                    ...erc20Calls(accountAddress, TO_ADDRESS),
                    ...erc721Calls(accountAddress)
                ]
            })
            console.log(`  [reg ${i + 1}] submitted → ${hash}`)
            return { hash, shouldFail: false }
        }
    )

    // Fail ops: reuse accounts[0..failCount-1], send a SECOND op per account using
    // nonce key=1 (parallel to key=0). Both estimate fine independently (full balance
    // visible during simulation), but key=0 runs first in the bundle and sends 0.09 ETH,
    // leaving only ~0.007 ETH — not enough for key=1 to also send 0.09 ETH → reverts.
    // Nonce encoding: (key << 64) | sequence — for key=1, seq=0: (1n << 64n)
    const failOpPromises: Promise<OpEntry>[] = Array.from(
        { length: failCount },
        async (_, i) => {
            const client = smartAccountClients[i % smartAccountClients.length]
            const nonceKey1 = 1n << 64n  // key=1, sequence=0 (first use of this key)
            const hash = await client.sendUserOperation({
                calls: [
                    { to: TO_ADDRESS, value: parseEther("0.09"), data: "0x" as `0x${string}` }
                ],
                nonce: nonceKey1
            })
            console.log(`  [fail ${i + 1}] submitted → ${hash}  (expected: FAIL — nonce key=1)`)
            return { hash, shouldFail: true }
        }
    )

    const allOps = await Promise.all([...regularOpPromises, ...failOpPromises])

    // -----------------------------------------------------------------------
    // Trigger one bundle containing all queued ops
    // -----------------------------------------------------------------------
    console.log(
        `\n[bundle] ${allOps.length} ops in mempool – triggering bundle …`
    )
    await sendBundleNow(altoRpc)

    // -----------------------------------------------------------------------
    // Wait for all receipts in parallel
    // -----------------------------------------------------------------------
    console.log("[wait] waiting for receipts …\n")

    const receipts = await Promise.all(
        allOps.map(async ({ hash, shouldFail }, i) => {
            const receipt = await pimlicoClient.waitForUserOperationReceipt({ hash })
            const expected = shouldFail ? "FAIL" : "ok"
            const actual = receipt.success ? "ok" : "FAIL"
            const match = expected === actual ? "✅" : "⚠️  unexpected"
            console.log(
                `  [${i + 1}] tx: ${receipt.receipt.transactionHash}` +
                `  success: ${receipt.success}  [expected: ${expected} ${match}]`
            )
            return receipt
        })
    )

    // -----------------------------------------------------------------------
    // Summary: count how many distinct bundle transactions were used
    // -----------------------------------------------------------------------
    const bundleTxSet = new Set(receipts.map((r) => r.receipt.transactionHash))
    const succeeded = receipts.filter((r) => r.success).length
    const failed = receipts.filter((r) => !r.success).length

    console.log(
        `\n[result] ${receipts.length} user ops settled in ${bundleTxSet.size} bundle transaction(s)` +
        `  (${succeeded} succeeded, ${failed} failed)`
    )

    if (bundleTxSet.size === 1) {
        console.log("[result] ✅  All ops packed into a single bundle tx!")
    } else {
        const txList = [...bundleTxSet]
            .map((tx, i) => `  tx[${i + 1}] ${tx}`)
            .join("\n")
        console.log(
            `[result] ℹ️  Ops spread across ${bundleTxSet.size} transactions:\n${txList}`
        )
    }

    // Restore auto-bundling for any subsequent interactions
    await setBundlingMode(altoRpc, "auto")
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})

/*
 * =============================================================================
 * HOW TO RUN
 * =============================================================================
 *
 * 1. Start Anvil (local EVM node) with a high gas limit:
 *
 *      anvil --port 8545 --gas-limit 30000000
 *
 * 2. Deploy ERC-4337 contracts onto Anvil (one-time setup):
 *
 *      pnpm tsx scripts/localDeployer/index.ts
 *
 * 3. Start the Alto bundler pointed at Anvil (uses config.localhost.json):
 *
 *      pnpm tsx src/cli/alto.ts run \
 *        --rpc-url http://127.0.0.1:8545 \
 *        --port 4337 \
 *        --enable-debug-endpoints true \
 *        --executor-private-keys 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
 *        --utility-private-key   0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
 *        --entrypoints 0x0000000071727De22E5E9d8BAf0edAc6f37da032
 *
 *    Or simply:
 *
 *      pnpm dev           # starts Anvil + contracts + Alto together
 *
 * 4. Run this script (from the repo root):
 *
 *      # Defaults: 3 user ops, EntryPoint v0.7, localhost URLs
 *      pnpm tsx test/e2e/send-multiple-user-ops.ts
 *
 *      # 3 regular ops + 2 intentionally failing ops (same accounts, nonce key=1):
 *      pnpm tsx test/e2e/send-multiple-user-ops.ts \
 *        --count      3 \
 *        --fail-count 2
 *
 *      # Conflux eSpace testnet:
 *      pnpm tsx test/e2e/send-multiple-user-ops.ts \
 *        --rpc-url    http://evmtestnet.confluxrpc.com \
 *        --alto-rpc   https://aa-bundle.confluxrpc.org \
 *        --funder-key 0x<YOUR_FUNDED_EOA_KEY> \
 *        --count      3 \
 *        --ep-version 0.7
 *
 *      # Use a custom accounts cache file:
 *      pnpm tsx test/e2e/send-multiple-user-ops.ts \
 *        --accounts-file /tmp/my-accounts.json
 *
 * Notes:
 *   - Accounts are funded via standard eth_sendTransaction from --funder-key.
 *     Funding is skipped on subsequent runs when the balance is already sufficient.
 *   - Generated private keys are cached in test/e2e/.accounts-cache.json.
 *     Delete that file to force new account generation.
 *   - The bundler must have `enable-debug-endpoints: true` (required for
 *     debug_bundler_setBundlingMode and debug_bundler_sendBundleNow).
 *   - Increase --count beyond the bundler's `max-bundle-size` to observe ops
 *     split across multiple bundle transactions.
 * =============================================================================
 */
