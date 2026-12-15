import { ethers } from "hardhat";
import { Client, AccountId, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";
import * as dotenv from "dotenv";

dotenv.config();

async function main() {
  const Factory = await ethers.getContractFactory("SolCipherRegistry");
  const contract = await Factory.deploy();
  await contract.waitForDeployment();
  const contractAddress = await contract.getAddress();

  const mirrorUrl =
    process.env.VITE_MIRROR_NODE_URL || "https://testnet.mirrornode.hedera.com";

  let contractId = "pending-check-hashscan";
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    const res = await fetch(`${mirrorUrl}/api/v1/contracts/${contractAddress}`);
    if (res.ok) {
      const data = await res.json();
      if (data.contract_id) {
        contractId = data.contract_id;
        break;
      }
    }
  }

  let topicId = "not-created";
  if (process.env.HEDERA_OPERATOR_ID && process.env.HEDERA_OPERATOR_KEY) {
    const client = Client.forTestnet().setOperator(
      AccountId.fromString(process.env.HEDERA_OPERATOR_ID),
      PrivateKey.fromStringDer(process.env.HEDERA_OPERATOR_KEY)
    );
    const tx = await new TopicCreateTransaction()
      .setTopicMemo("SolCipher Hedera Document Audit Log v1")
      .execute(client);
    const receipt = await tx.getReceipt(client);
    topicId = receipt.topicId?.toString() ?? "failed";
    client.close();
  }

  console.log("Deployment complete:");
  console.log(`VITE_CONTRACT_ADDRESS=${contractAddress}`);
  console.log(`VITE_CONTRACT_ID=${contractId}`);
  console.log(`VITE_HCS_TOPIC_ID=${topicId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});