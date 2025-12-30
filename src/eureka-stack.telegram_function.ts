import type { CloudWatchAlarmEvent } from "aws-lambda";

const TELEGRAM_URL = (token: string) => `https://api.telegram.org/bot${token}`;

const sendTelegramMessage = async (
  token: string,
  message: string,
  chatId: string,
  messageThreadId?: string,
) =>
  fetch(`${TELEGRAM_URL(token)}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      text: message,
      parse_mode: "HTML",
      chat_id: chatId,
      message_thread_id: messageThreadId,
    }),
  });

const getSecret = (name: string) =>
  fetch(
    `http://localhost:${process.env.PARAMETERS_SECRETS_EXTENSION_HTTP_PORT}/systemsmanager/parameters/get/?name=${name}&withDecryption=true`,
    {
      method: "GET",
      headers: {
        "X-Aws-Parameters-Secrets-Token": process.env.AWS_SESSION_TOKEN!,
      },
    },
  );

export const handler = async (event: CloudWatchAlarmEvent): Promise<void> => {
  try {
    const { state, previousState, alarmName } = event.alarmData;

    const tokenResponse = await getSecret(
      process.env.APP_TELEGRAM_TOKEN_SSM_SECRET!,
    );

    if (!tokenResponse.ok) {
      throw "error while retrieving token";
    }

    const tokenParameter = await tokenResponse.json();
    const token = tokenParameter.Parameter.Value;

    const message = [
      `<b>${getEmojiFromState(state.value)} Alarm: ${alarmName}</b>`,
    ];
    message.push(`<b>State</b>: ${previousState.value} → ${state.value}`);
    message.push("");
    message.push(`<b>Reason</b>: ${state.reason}`);
    message.push(`<b>Timestamp</b>: ${state.timestamp}`);

    const response = await sendTelegramMessage(
      token,
      message.join("\n"),
      process.env.APP_TELEGRAM_CHAT_ID!,
      process.env.APP_TELEGRAM_THREAD_ID,
    );

    if (response.ok) {
      return;
    }

    const body = await response.json();

    console.log(JSON.stringify({ body, event, message }));

    throw response.status;
  } catch (error) {
    console.error(error);

    throw error;
  }
};

const getEmojiFromState = (state: string) => {
  switch (state) {
    case "OK":
      return "🟢";
    case "ALARM":
      return "🔴";
    case "INSUFFICIENT_DATA":
      return "⚪️";
    default:
      return "🟠";
  }
};
