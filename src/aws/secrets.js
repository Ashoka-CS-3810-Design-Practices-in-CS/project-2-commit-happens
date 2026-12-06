// AWS-INTEGRATION [2: AWS Secrets Manager]
//
// What to create on AWS:
//   A secret (type "Other") whose value is a JSON object:
//     { "DATABASE_URL": "postgres://...rds.amazonaws.com:5432/ashoka_library",
//       "SESSION_SECRET": "<64 random characters>",
//       "JOBS_TOKEN": "<64 random characters>" }
//   Set APP_SECRET_ARN on the service to that secret's ARN.
//
// IAM permission needed by the task / instance role:
//   secretsmanager:GetSecretValue on that one secret (deploy/iam-policy.json).
//
// Credentials: the SDK picks up the ECS task role / EC2 instance profile on its
// own. Never put AWS access keys in the environment or the repository.

export async function fetchAppSecret(secretArn, region) {
  // Imported lazily so that local development never loads the AWS SDK.
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({ region });
  const out = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
  return JSON.parse(out.SecretString || '{}');
}
