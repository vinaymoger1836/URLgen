# Deploying URLGen — $0, live, step by step

The production setup costs nothing. Every hostname is a free one, and every service is on a
free plan or runs on AWS credits.

| Piece           | Address                                   | Runs on                                   |
| --------------- | ----------------------------------------- | ----------------------------------------- |
| Short links     | `https://urlgen.<sub>.workers.dev/<slug>` | Cloudflare Workers + KV (free plan)       |
| Dashboard       | `https://urlgen-<name>.vercel.app`        | Vercel (Hobby)                            |
| API / origin    | `https://urlgen-<name>.duckdns.org`       | AWS EC2 + Docker Compose, Caddy for HTTPS |
| Source of truth | DynamoDB `urlgen-links`, ap-south-1       | AWS (always-free 25 RCU / 25 WCU)         |
| Code + CI/CD    | public GitHub repo                        | GitHub Actions (free for public repos)    |

Placeholders used throughout: `<you>` = GitHub username, `<name>` = your DuckDNS subdomain
suffix, `<sub>` = your workers.dev subdomain, `<account-id>` = 12-digit AWS account id,
`<instance-id>` = the EC2 instance id (`i-…`).

**Who does what.** Part B is the code, and it is in the repo. Everything else is clicks
and commands you run with your own accounts.

**Never paste a secret into a file in this repo, a chat, an issue or a screenshot.** Secrets
go in exactly three places: AWS SSM Parameter Store, Cloudflare Worker secrets, and GitHub
Actions secrets.

---

## How the money works (read this once)

A new AWS account chooses between a **Free plan** and a **Paid plan** at signup. That has been
true since AWS changed its free tier in July 2025; check what your account got under
**Billing and Cost Management → Credits**. On the **Free plan**:

- You get **$100 of credits at signup**, plus up to $100 more for completing onboarding
  activities. Two of those activities, setting a budget and launching an EC2 instance, are
  steps in this guide anyway.
- **You cannot be charged.** EC2, the public IP and the disk draw down credits.
- **The plan ends after 6 months, or when the credits run out, whichever comes first.** AWS
  then closes the account unless you upgrade to paid. ⚠️ **Set a calendar reminder at month 5.**
  The decision at that point is whether to upgrade (about $14–22/month), or move the origin
  and the table to another free host. Compose is used here partly to keep that move cheap.
- DynamoDB's 25 RCU / 25 WCU is an always-free offer and should not use credits.

Approximate monthly burn in ap-south-1 at on-demand prices. **Confirm against the console**,
because prices change:

|                | t3.micro (1 GB) | t3.small (2 GB) |
| -------------- | --------------- | --------------- |
| Instance, 24/7 | ~$8.2           | ~$16.4          |
| Public IPv4    | ~$3.6           | ~$3.6           |
| 20 GB gp3 disk | ~$1.8           | ~$1.8           |
| **Per month**  | **~$13.6**      | **~$21.8**      |
| 6 months       | ~$82            | ~$131           |

**Rule:** if your total credits are **≥ $140**, use **t3.small**: ClickHouse is much happier
with 2 GB. With only $100, use **t3.micro**; Part B tunes the memory caps for it.

---

## Part A — Accounts (you, ~1 hour, no code needed)

### A1. Harden the AWS account

1. Sign in as root. Open **IAM → Dashboard → Add MFA** and add an authenticator app for root.
2. **IAM → Users → Create user**, named `<you>-admin`. Tick **Provide user access to the AWS
   Management Console** and attach the **AdministratorAccess** policy.
   **Do not create access keys**: nothing in this guide needs them.
3. Sign out, sign in as `<you>-admin`, and add MFA for that user too. Use this user from now on.
4. Top-right region selector: **Asia Pacific (Mumbai) ap-south-1**. Every AWS step below
   assumes it.

### A2. Budget alarm

1. **Billing and Cost Management → Budgets → Create budget → Use a template → Zero spend
   budget**. Enter your email and create it.
2. Bookmark **Billing → Credits**. It shows how many credits are left.

### A3. Cloudflare

1. Sign up at dash.cloudflare.com (free) and verify your email.
2. **Workers & Pages** → when asked, choose your **workers.dev subdomain**. Pick something
   short; it becomes `<sub>` in every short link.

### A4. DuckDNS (the origin's free hostname)

1. Go to duckdns.org and sign in with GitHub.
2. Under _domains_, type `urlgen-<name>` and click **add domain**. Leave the IP as it is; the
   server updates it itself.
3. The **token** at the top of the page is a secret. You will put it in SSM in step C3 and
   nowhere else.

### A5. Google Safe Browsing key (strongly recommended for demo mode)

Demo mode lets strangers create links. The key is what stops a phishing URL from being
shortened on your domain.

1. Go to console.cloud.google.com and create a project named `urlgen`.
2. **APIs & Services → Library → "Safe Browsing API" → Enable**.
3. **Credentials → Create credentials → API key**. Click the new key, then under **API
   restrictions** choose **Restrict key → Safe Browsing API**, and save.
4. Keep it for step C3. If Google demands a billing account, skip this step: the API fails
   open, and the rate limits plus 24-hour sandbox expiry still apply.

### A6. Vercel

Sign up at vercel.com **with GitHub** (Hobby plan). Don't import anything yet.

---

## Part B — Code (done)

All of this is in the repo, and it has been run end to end locally. The image was built
and the full production compose stack was started with dummy secrets. A request went in
through Caddy's HTTPS, a click went through the buffer and the flusher into ClickHouse, and
it came back out of the analytics API. Checked along the way:

- Only Caddy publishes a port.
- ClickHouse refuses requests without its password and cannot reach the internet.
- A forged `X-Forwarded-For` header is ignored.
- The API's filesystem is read-only.
- The whole stack idles at about 170 MB.

What local testing cannot cover is AWS itself: the instance role, SSM, DuckDNS and the
real certificate. C6 is the first time those meet.

1. ✅ **Demo mode** in the API and the dashboard (`DEMO_MODE` / `NEXT_PUBLIC_DEMO_MODE`):
   - Visitors get a random `sandbox-<uuid>` owner kept in the browser. Their links are forced
     to expire within 24 hours and cannot take a custom slug.
   - A **showcase** owner holds curated links whose analytics anyone can view and nobody can
     change through the public API. Writes to it need `ADMIN_API_TOKEN`; see F2.
   - The home page opens with the shorten box, then the showcase, so a recruiter sees real
     traffic before creating anything. Every link has a **Visit** button that goes through
     the real redirect, so the visitor's own click shows up on the chart.
   - Also fixed: an owner could re-enable a link an operator had taken down
     (`THREAT_MODEL.md` §1.8).
2. ✅ `apps/api/Dockerfile`: each entry point is bundled into one `.mjs` file, so the
   runtime image is Node plus those files, with no `node_modules`, running as non-root.
   `.dockerignore` is an allowlist, so secret files cannot reach a layer.
3. ✅ `infra/deploy/compose.prod.yml`: Caddy, the API, the click flusher as its own process,
   Redis and ClickHouse. Memory caps are tuned for a 1 GB box plus swap, and only Caddy
   publishes a port. Redis and ClickHouse sit on an internal network with no internet route.
4. ✅ `infra/deploy/Caddyfile`: automatic Let's Encrypt for the DuckDNS name, and a reverse proxy
   to the API. `TRUSTED_PROXIES` is set to Caddy only, so per-IP rate limits key on the real
   visitor.
5. ✅ `infra/deploy/bootstrap.sh` (one-time host setup) and `infra/deploy/deploy.sh` (render
   `.env` from SSM, pull or build, start in order), plus systemd timers for the DuckDNS
   updater and the daily Safe Browsing re-scan.
6. ✅ Worker renamed `urlgen` for a shorter URL. The production `ORIGIN_API_BASE` is
   passed at deploy time (D4), never written into `wrangler.toml`.
7. ✅ GitHub workflows: `ci.yml`, `deploy-api.yml`, `deploy-edge.yml`.

---

## Part C — AWS resources

### C1. DynamoDB table (CloudShell, no access keys needed)

> **CloudShell unavailable?** New accounts can wait up to two days for verification.
> Create the table in the DynamoDB console instead, using the same settings as
> `infra/dynamodb-table.json`. Then **edit the capacity afterwards** to 11/11 for the
> table and 7/7 for each index, with auto scaling off. The create page can give each
> index the table's 11/11, and 33 is over the free 25.

CloudShell is a free browser terminal that is already signed in as you.

1. Click the **CloudShell** icon (`>_`) in the console's top bar. Region must be ap-south-1.
2. Run:
   ```bash
   git clone https://github.com/<you>/URLgen.git
   aws dynamodb create-table --cli-input-json file://URLgen/infra/dynamodb-table.json
   aws dynamodb wait table-exists --table-name urlgen-links
   aws dynamodb update-time-to-live --table-name urlgen-links \
     --time-to-live-specification "Enabled=true,AttributeName=ttl"
   ```
3. Check under **DynamoDB → Tables → urlgen-links → Additional settings**:
   - Capacity mode: **Provisioned**, 11/11 on the table and 7/7 on each index (25/25 total).
   - **Auto scaling off.** Auto scaling would raise capacity past the free 25.
   - TTL **on**, attribute `ttl`.

### C2. IAM role for the server

The server reaches DynamoDB and its config through this role, so no AWS key ever sits on the
box.

1. **IAM → Roles → Create role → AWS service → EC2 → Next**.
2. Attach **AmazonSSMManagedInstanceCore**. It lets you open a shell from the browser, so no
   SSH port is needed.
3. Name it `urlgen-origin-role` and create it.
4. Open the role → **Add permissions → Create inline policy → JSON**, paste the policy below,
   and name it `urlgen-origin`:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "LinksTable",
         "Effect": "Allow",
         "Action": [
           "dynamodb:GetItem",
           "dynamodb:PutItem",
           "dynamodb:UpdateItem",
           "dynamodb:DeleteItem",
           "dynamodb:Query",
           "dynamodb:Scan"
         ],
         "Resource": [
           "arn:aws:dynamodb:ap-south-1:*:table/urlgen-links",
           "arn:aws:dynamodb:ap-south-1:*:table/urlgen-links/index/*"
         ]
       },
       {
         "Sid": "Config",
         "Effect": "Allow",
         "Action": ["ssm:GetParametersByPath", "ssm:GetParameters", "ssm:GetParameter"],
         "Resource": "arn:aws:ssm:ap-south-1:*:parameter/urlgen/prod*"
       }
     ]
   }
   ```

### C3. Secrets and config in SSM Parameter Store

Standard parameters are free. Everything lives under `/urlgen/prod/`.

**Generated secrets.** Create them in CloudShell; the values are never displayed:

```bash
gen() { openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-48; }
for n in INTERNAL_API_TOKEN ADMIN_API_TOKEN VISITOR_HASH_SALT CLICKHOUSE_PASSWORD; do
  aws ssm put-parameter --name "/urlgen/prod/$n" --type SecureString \
    --value "$(gen)" --no-overwrite > /dev/null && echo "created $n"
done
aws ssm put-parameter --name /urlgen/prod/API_HOSTNAME --type String \
  --value "urlgen-<name>.duckdns.org"
aws ssm put-parameter --name /urlgen/prod/DUCKDNS_DOMAIN --type String --value "urlgen-<name>"
```

**Secrets you got from other sites.** Add them in the console: **Systems Manager → Parameter
Store → Create parameter → Type: SecureString**, then paste the value:

| Name                                 | Value from                  |
| ------------------------------------ | --------------------------- |
| `/urlgen/prod/DUCKDNS_TOKEN`         | A4                          |
| `/urlgen/prod/SAFE_BROWSING_API_KEY` | A5 (skip if you skipped A5) |

`CLOUDFLARE_*`, `SHORT_DOMAIN` and `CORS_ORIGINS` are added later, in D5 and F1, once those
values exist.

### C4. Security group

**EC2 → Security Groups → Create security group**, named `urlgen-web`, in the default VPC.
Add these inbound rules:

| Type  | Port | Source             | Why                                                                |
| ----- | ---- | ------------------ | ------------------------------------------------------------------ |
| HTTP  | 80   | 0.0.0.0/0 and ::/0 | Let's Encrypt validation; Caddy redirects everything else to HTTPS |
| HTTPS | 443  | 0.0.0.0/0 and ::/0 | The API, for the browser dashboard and the Worker                  |

**No SSH rule.** Redis (6379), ClickHouse (8123) and the API (3001) are never opened; they are
reachable only inside Docker's network.

### C5. Launch the instance

**EC2 → Instances → Launch instance**:

1. **Name:** `urlgen-origin`
2. **AMI:** Ubuntu Server 24.04 LTS, **64-bit (x86)**
3. **Instance type:** `t3.small` or `t3.micro`, following the rule in _How the money works_
4. **Key pair:** _Proceed without a key pair_. You connect through Session Manager.
5. **Network settings → Edit:** default VPC, **Auto-assign public IP: Enable**, _Select
   existing security group_ → `urlgen-web`
6. **Storage:** 20 GiB **gp3**
7. **Advanced details:**
   - **IAM instance profile:** `urlgen-origin-role`
   - **Credit specification: Standard.** ⚠️ t3 defaults to _Unlimited_, which bills extra
     for sustained CPU.
   - **Metadata version:** V2 only (token required)
8. **Launch**, then copy the **instance id** (`i-…`).

### C6. First boot

1. Wait about 3 minutes, then **EC2 → urlgen-origin → Connect → Session Manager → Connect**.
   A shell opens in the browser.
2. Run:
   ```bash
   sudo -i
   git clone https://github.com/<you>/URLgen.git /opt/urlgen/src
   bash /opt/urlgen/src/infra/deploy/bootstrap.sh   # swap, Docker, DuckDNS updater
   bash /opt/urlgen/src/infra/deploy/deploy.sh      # .env from SSM, build, start
   ```
   With no arguments, `deploy.sh` builds the image on the instance. That takes a few
   minutes the first time. Once CI/CD (Part G) is set up, deploys pull a prebuilt image
   instead.
3. From your own machine: `curl https://urlgen-<name>.duckdns.org/health` should return
   `{"status":"ok",…}`.
   The first request can take about 30 seconds while Caddy obtains its certificate.

---

## Part D — Cloudflare Worker (your laptop, in the repo)

1. `pnpm --filter @urlgen/edge exec wrangler login`. A browser opens; approve it.
2. Create the KV namespaces:
   ```bash
   pnpm --filter @urlgen/edge exec wrangler kv namespace create LINKS
   pnpm --filter @urlgen/edge exec wrangler kv namespace create LINKS --preview
   ```
   Paste the two ids into `apps/edge/wrangler.toml` (`id` and `preview_id`). Namespace ids
   are not secrets.
3. Set the Worker's copy of the internal token. It must equal the SSM value:
   - Open **Parameter Store → `/urlgen/prod/INTERNAL_API_TOKEN` → Show decrypted value** and
     copy it. Or, in CloudShell, run
     `aws ssm get-parameter --name /urlgen/prod/INTERNAL_API_TOKEN --with-decryption --query Parameter.Value --output text`.
   - On your laptop, run `pnpm --filter @urlgen/edge exec wrangler secret put INTERNAL_API_TOKEN`
     and paste the value at the prompt.
   - Clear your clipboard afterwards (`Set-Clipboard -Value " "` in PowerShell).
4. Deploy, passing the origin. Without `--var`, the Worker falls back to the local
   `127.0.0.1` default and every cache miss fails:
   ```bash
   pnpm --filter @urlgen/edge exec wrangler deploy --var ORIGIN_API_BASE:https://urlgen-<name>.duckdns.org
   ```
   Note the printed URL, `https://urlgen.<sub>.workers.dev`.
5. Let the origin invalidate the edge cache:
   - Go to **My Profile → API Tokens → Create Token → Custom token**, named `urlgen-origin-kv`.
     Grant **Account → Workers KV Storage → Edit**, with Account Resources set to _Include →
     your account_. **That one permission and nothing else.**
   - Add three SSM SecureStrings:

     | Name                                      | Value                                            |
     | ----------------------------------------- | ------------------------------------------------ |
     | `/urlgen/prod/CLOUDFLARE_API_TOKEN`       | that token                                       |
     | `/urlgen/prod/CLOUDFLARE_ACCOUNT_ID`      | from **Workers & Pages** overview, right sidebar |
     | `/urlgen/prod/CLOUDFLARE_KV_NAMESPACE_ID` | the **non-preview** id from step 2               |

   All three or none: the API refuses to start with a partial set.

---

## Part E — Dashboard on Vercel

1. In Vercel, go to **Add New → Project → Import** `<you>/URLgen`.
2. **Root Directory:** `apps/web`. The framework is auto-detected as Next.js; the build script
   already passes `--webpack`, which is required.
3. **Settings → Node.js Version:** 24.x.
4. **Environment Variables:**

   | Name                       | Value                               |
   | -------------------------- | ----------------------------------- |
   | `NEXT_PUBLIC_API_BASE`     | `https://urlgen-<name>.duckdns.org` |
   | `NEXT_PUBLIC_SHORT_DOMAIN` | `urlgen.<sub>.workers.dev`          |
   | `NEXT_PUBLIC_DEMO_MODE`    | `true`                              |

   These are compiled into the browser bundle, **so they must never hold a secret**.

5. **Deploy**, then note the URL, `https://urlgen-<name>.vercel.app`.
6. If the install fails on the pnpm version, add the environment variable
   `ENABLE_EXPERIMENTAL_COREPACK=1` and redeploy.

---

## Part F — Wire it together and verify

### F1. Add the last two settings

Add these SSM parameters as Type **String**:

| Name                        | Value                                                         |
| --------------------------- | ------------------------------------------------------------- |
| `/urlgen/prod/SHORT_DOMAIN` | `urlgen.<sub>.workers.dev`                                    |
| `/urlgen/prod/CORS_ORIGINS` | `https://urlgen-<name>.vercel.app` (exact, no trailing slash) |

Then restart the stack from the Session Manager shell:
`sudo bash /opt/urlgen/src/infra/deploy/deploy.sh`

### F2. Add showcase links

The showcase is what a recruiter sees first, so give it two or three links you would
actually share: your GitHub repo, your LinkedIn, your resume. Run this from CloudShell, so
the admin token never touches your laptop. Repeat it per link with a different `url` and
`customSlug`:

```bash
ADMIN=$(aws ssm get-parameter --name /urlgen/prod/ADMIN_API_TOKEN --with-decryption \
  --query Parameter.Value --output text)
curl -s https://urlgen-<name>.duckdns.org/api/links \
  -H "x-admin-token: $ADMIN" -H "content-type: application/json" \
  -d '{"url":"https://github.com/<you>/URLgen","customSlug":"code"}'
unset ADMIN
```

The response carries the short URL. Showcase links never expire and only the admin token can
change them. **Share them** (README, resume, LinkedIn) so the analytics fill with real
traffic.

### F3. Smoke test

- [ ] `curl https://urlgen-<name>.duckdns.org/health` returns 200
- [ ] Dashboard loads, with no CORS errors in the browser console
- [ ] Create a link on the dashboard and open the short URL. You get a 302 to the target.
- [ ] Open it again. The second hit is served from KV: the API log shows one
      `/internal/resolve` for the two hits.
- [ ] The click appears on the dashboard within about 15 seconds
- [ ] `curl -I https://urlgen.<sub>.workers.dev/doesnotexist` returns 404 with the branded page
- [ ] In a private window (a fresh sandbox), the showcase is visible, but the first window's
      sandbox links are not

### F4. Measure (closes Phase 2's outstanding deliverable)

Two geographies, both measured with `HEAD` requests: they take the same KV path as a real
click but are not counted, so measuring does not pollute the analytics.

1. **India:** measured from a laptop through the Mumbai PoP (`BOM`). 200 warm redirects:
   **p50 26.1 ms, p95 40.7 ms**, p99 45.5 ms. 105.6 ms for the first request, which
   includes the TCP and TLS handshakes.
2. **US:** add the repository variable `EDGE_BASE_URL` = `https://urlgen.<sub>.workers.dev`,
   then go to **Actions → measure-edge → Run workflow**, give it a showcase slug, and
   read the numbers from the job log.

---

## Part G — CI/CD with no long-lived keys

### G1. GitHub → AWS trust (OIDC)

1. **IAM → Identity providers → Add provider → OpenID Connect.**
   Provider URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`.
2. **IAM → Roles → Create role → Web identity.** Choose that provider and audience, then set
   **GitHub organization** `<you>`, **repository** `URLgen` and **branch** `main`. Only pushes
   to `main` can assume the role; forks and PRs cannot.
3. Skip managed policies, name it `urlgen-github-deploy`, and create it.
4. Add an inline policy, replacing `<account-id>` and `<instance-id>`:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": "ssm:SendCommand",
         "Resource": [
           "arn:aws:ec2:ap-south-1:<account-id>:instance/<instance-id>",
           "arn:aws:ssm:ap-south-1::document/AWS-RunShellScript"
         ]
       },
       {
         "Effect": "Allow",
         "Action": ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"],
         "Resource": "*"
       }
     ]
   }
   ```
   The role can run a command on that one instance and do nothing else in the account.

### G2. A second Cloudflare token, for CI only

**My Profile → API Tokens → Create Token → template "Edit Cloudflare Workers"**, scoped to
your account. Keep it separate from the origin's KV token, so revoking one does not break the
other.

### G3. GitHub repo settings

Under **Settings → Secrets and variables → Actions**:

| Kind     | Name                    | Value                               |
| -------- | ----------------------- | ----------------------------------- |
| Variable | `AWS_REGION`            | `ap-south-1`                        |
| Variable | `AWS_DEPLOY_ROLE_ARN`   | ARN of `urlgen-github-deploy`       |
| Variable | `EC2_INSTANCE_ID`       | `<instance-id>`                     |
| Variable | `ORIGIN_API_BASE`       | `https://urlgen-<name>.duckdns.org` |
| Secret   | `CLOUDFLARE_API_TOKEN`  | the G2 token                        |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | your account id                     |

Then:

- **Settings → Branches → Add rule** for `main`: require the `ci` check to pass.
- **The first `deploy-api` run is expected to fail at its last step.** GHCR creates the
  package as private, so the instance cannot pull it. Go to **your profile → Packages →
  urlgen-api → Package settings → Change visibility → Public**, then re-run the workflow. The image holds only code that is already public,
  and `.dockerignore` keeps `.env` out of it. Making it public lets the server pull it without
  a stored credential.
- Vercel needs no workflow: it already redeploys on every push to `main`.

---

## Part H — Keeping it alive

- **Uptime monitoring:** sign up for UptimeRobot (free). Add an HTTP(S) monitor on
  `https://urlgen-<name>.duckdns.org/health` with keyword `ok`, and one on a showcase short
  link. You get email alerts, and its free public status page is worth linking from the README.
- **Backups:** **EC2 → Lifecycle Manager → Create policy**: weekly EBS snapshot of the
  instance's volume, keep 2. It costs a few cents of credit per month.
- **Safe Browsing re-scan:** `bootstrap.sh` installs it as a daily systemd timer (03:30
  UTC); `journalctl -u urlgen-rescan` shows each run. Exit code 2
  means it disabled a link.
- **Leaked secret:** rotate first. Write a new value to SSM, run `deploy.sh`, and re-run
  `wrangler secret put` if it was `INTERNAL_API_TOKEN`. Clean up afterwards.
- **Month 5:** decide whether to upgrade the AWS account or migrate. See _How the money works_.
