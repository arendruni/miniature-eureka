import {
  CfnOutput,
  Duration,
  Stack,
  StackProps,
  aws_cloudwatch as cw,
  aws_cloudwatch_actions as cwa,
  aws_iam as iam,
  aws_lambda_nodejs as lambda,
  aws_lambda as lambda2,
  aws_route53 as r53,
  aws_sns as sns,
  aws_sns_subscriptions as snss,
  aws_logs as logs,
} from "aws-cdk-lib";
import { Statement } from "cdk-iam-floyd";
import { Construct } from "constructs";

interface EurekaStackProps extends StackProps {
  /**
   * Record name to be created and the updated from the lambda
   */
  recordName?: string;

  /**
   * Route53 hosted zone attributes
   */
  hostedZone?: r53.HostedZoneAttributes;

  /**
   * Email address that will receive the cloudwatch alarms notifications
   */
  snsEmail: string;

  /**
   * Lambda invocation scheduled cron period in seconds (Lambda is called every
   * `lambdaInvocationPeriod` seconds). This is needed in order to trigger the
   * missing data alarm
   *
   * @default Duration.minutes(30).toSeconds()
   */
  lambdaInvocationPeriod?: number;

  /**
   * Telegram chat id and thread id
   */
  telegramConfig: {
    chatId: string;
    threadId?: string;
  };
}

export class EurekaStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    {
      recordName,
      hostedZone,
      snsEmail,
      telegramConfig,
      lambdaInvocationPeriod = Duration.minutes(30).toSeconds(),
      ...props
    }: EurekaStackProps,
  ) {
    super(scope, id, props);

    if (hostedZone) {
      new r53.ARecord(this, "healthcheck_domain", {
        target: r53.RecordTarget.fromValues("0.0.0.0"),
        zone: r53.HostedZone.fromHostedZoneAttributes(
          this,
          "root_hosted_zone",
          hostedZone,
        ),
        ttl: Duration.minutes(5),
        recordName,
      });
    }

    const { chatId, threadId } = telegramConfig;

    // create lambda that will receive sns messages and send it via telegram
    const telegramFn = new lambda.NodejsFunction(this, "telegram_function", {
      timeout: Duration.seconds(30),
      runtime: lambda2.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "telegram_function_log_group", {
        retention: logs.RetentionDays.FIVE_DAYS,
      }),
      paramsAndSecrets: lambda2.ParamsAndSecretsLayerVersion.fromVersion(
        lambda2.ParamsAndSecretsVersions.V1_0_103,
      ),
      retryAttempts: 0,
      environment: {
        APP_TELEGRAM_TOKEN_SSM_SECRET: "telegram_bot_token",
        APP_TELEGRAM_CHAT_ID: chatId,
        ...(threadId && { APP_TELEGRAM_THREAD_ID: threadId }),
      },
    });

    telegramFn.addToRolePolicy(new Statement.Ssm().toGetParameter());
    telegramFn.addToRolePolicy(new Statement.Kms().toDecrypt());

    // create lambda function
    const fn = new lambda.NodejsFunction(this, "healthcheck_function", {
      timeout: Duration.seconds(30),
      runtime: lambda2.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "healthcheck_function_log_group", {
        retention: logs.RetentionDays.FIVE_DAYS,
      }),
      environment: {
        ...(recordName && { APP_RECORD_NAME: recordName }),
        ...(hostedZone && { APP_HOSTEDZONE_ID: hostedZone.hostedZoneId }),
      },
    });

    if (hostedZone) {
      // give lambda permission to update r53 record
      fn.addToRolePolicy(
        new Statement.Route53()
          .toListResourceRecordSets()
          .toChangeResourceRecordSets()
          .onHostedzone(hostedZone.hostedZoneId),
      );
    }

    // create an alarm for lambda invocations
    const invocationsAlarm = fn
      // NOTE: missing data will be triggered after three evaluation period, so the
      // `period` prop should be set to 1/3 of lambda invocation cron
      .metricInvocations({
        period: Duration.seconds(Math.trunc(lambdaInvocationPeriod / 3)),
      })
      .createAlarm(this, "healthcheck_lambda_invocations_alarm", {
        evaluationPeriods: 1,
        threshold: 1,
        comparisonOperator: cw.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cw.TreatMissingData.BREACHING,
      });

    // lambda errors alarm
    const errorsAlarm = fn
      .metricErrors({ period: Duration.seconds(lambdaInvocationPeriod) })
      .createAlarm(this, "healthcheck_lambda_errors", {
        evaluationPeriods: 1,
        threshold: 0,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cw.TreatMissingData.IGNORE,
      });

    // attach telegram lambda to receive cloudwatch alarms
    const telegramAlarmAction = new cwa.LambdaAction(telegramFn);

    invocationsAlarm.addAlarmAction(telegramAlarmAction);
    invocationsAlarm.addOkAction(telegramAlarmAction);
    errorsAlarm.addAlarmAction(telegramAlarmAction);
    errorsAlarm.addOkAction(telegramAlarmAction);

    const telegramErrorsActions = telegramFn
      .metricErrors({ period: Duration.seconds(lambdaInvocationPeriod) })
      .createAlarm(this, "telegram_errors", {
        evaluationPeriods: 1,
        threshold: 0,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cw.TreatMissingData.IGNORE,
      });

    // create an alarm topic, this will be used to be alerted when telegram
    // topic has an error and also as a backup topic
    const emailTopic = new sns.Topic(this, "email_alarm_topic");
    emailTopic.addSubscription(new snss.EmailSubscription(snsEmail));

    const snsEmailAlarmAction = new cwa.SnsAction(emailTopic);
    telegramErrorsActions.addAlarmAction(snsEmailAlarmAction);
    telegramErrorsActions.addOkAction(snsEmailAlarmAction);

    // give permission to telegram lambda to publish topic
    telegramFn.addToRolePolicy(
      new Statement.Sns().toPublish().onTopic(emailTopic.topicName),
    );

    // create lambda function url
    const fnUrl = fn.addFunctionUrl({
      authType: lambda2.FunctionUrlAuthType.AWS_IAM,
    });

    // create user that will invoke the lambda
    const invokeUser = new iam.User(this, "lambda-invoke-user");

    const invokeFnStatement = new Statement.Lambda()
      .allow()
      .toInvokeFunctionUrl()
      .ifFunctionUrlAuthType(lambda2.FunctionUrlAuthType.AWS_IAM);
    invokeFnStatement.addResources(fnUrl.functionArn);
    invokeFnStatement.freeze();

    const invokeFnPolicy = new iam.Policy(this, "lambda_invoke_policy", {
      statements: [invokeFnStatement],
    });
    invokeUser.attachInlinePolicy(invokeFnPolicy);

    // output the user in cloudformation's exports
    new CfnOutput(this, "lambda_invoke_user_export", {
      value: invokeUser.userArn,
      exportName: `${this.stackName}-lambda-invoke-user`,
    });

    new CfnOutput(this, "lambda_invoke_url", {
      value: fnUrl.url,
      exportName: `${this.stackName}-lambda-invoke-url`,
    });
  }
}
