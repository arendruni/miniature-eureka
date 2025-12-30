import * as cdk from "aws-cdk-lib";
import { EurekaStack } from "../src/eureka-stack";
import dotenv from "dotenv-flow";

dotenv.config();

const app = new cdk.App();

new EurekaStack(app, "EurekaApp", {
  recordName: process.env.RECORD_NAME,
  hostedZone:
    process.env.HOSTED_ZONE_ID && process.env.ZONE_NAME
      ? {
          hostedZoneId: process.env.HOSTED_ZONE_ID,
          zoneName: process.env.ZONE_NAME,
        }
      : undefined,
  snsEmail: process.env.SNS_EMAIL!,
  telegramConfig: {
    chatId: process.env.APP_TELEGRAM_CHAT_ID!,
    threadId: process.env.APP_TELEGRAM_THREAD_ID,
  },
  env: { region: process.env.REGION ?? process.env.AWS_REGION },
});
