import {Address, encodeFunctionData, erc20Abi} from "viem";

export function op(account: string, recipient: string) {
	const MINT_AMOUNT = BigInt(0) * BigInt(1e18); // 100 tokens with 18 decimals
	// Execute two user operations in a batch
	const TOKEN_CONTRACT = "0x1eb25d1f19adaf8cb75a17677aea5167705deb8a";
		return [
			{
				// UserOperation 1: Mint ERC20 tokens to the smart account
				to: TOKEN_CONTRACT as Address,
				value: 0n,
				data: encodeFunctionData({
					abi: erc20Abi,
					functionName: "approve",
					args: [account as Address, MINT_AMOUNT]
				})
			},
			{
				// UserOperation 2: Transfer ERC20 tokens to recipient
				to: TOKEN_CONTRACT as Address,
				value: 0n,
				data: encodeFunctionData({
					abi: erc20Abi,
					functionName: "transfer",
					args: [recipient as Address, MINT_AMOUNT]
				})
			}
		]
}
