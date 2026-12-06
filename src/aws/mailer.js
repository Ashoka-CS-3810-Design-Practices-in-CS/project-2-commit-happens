// Outgoing email. Only src/services/notifications.js calls this.
//
// Drivers (MAIL_DRIVER):
//   console  writes the message to the log; used locally and in tests
//   ses      Amazon SES

import { config } from '../config.js';
import { log } from '../http.js';

// ---------------------------------------------------------------------------
// AWS-INTEGRATION [5: Amazon SES]
//
// What to create on AWS:
//   1. Verify a sender identity in SES (a domain, or a single address) and set
//      SES_FROM_ADDRESS to an address under it.
//   2. New SES accounts are in the sandbox and can only send to verified
//      addresses. Request production access before real users rely on email.
//
// IAM permission needed by the task / instance role (deploy/iam-policy.json):
//   ses:SendEmail on the verified identity.
//
// A failure here never undoes a loan or a hold (ER8): the caller records the
// error on the notification row and the worker retries later.
// ---------------------------------------------------------------------------
function sesDriver() {
  let clientPromise;
  const sdk = () => (clientPromise ??= (async () => {
    const ses = await import('@aws-sdk/client-sesv2');
    return { ses, client: new ses.SESv2Client({ region: config.aws.region }) };
  })());

  return {
    async send({ to, subject, text }) {
      const { ses, client } = await sdk();
      await client.send(new ses.SendEmailCommand({
        FromEmailAddress: config.aws.sesFrom,
        Destination: { ToAddresses: [to] },
        Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } },
      }));
    },
  };
}

function consoleDriver() {
  return {
    async send({ to, subject }) {
      log('info', 'email (console driver, not actually sent)', { to, subject });
    },
  };
}

let driver;
export function mailer() {
  if (!driver) driver = config.mailDriver === 'ses' ? sesDriver() : consoleDriver();
  return driver;
}

// Lets tests substitute a failing or recording mailer.
export function setMailerForTests(fake) {
  driver = fake;
}
