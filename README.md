# ResumeRank — AI Resume / Job-Description Matcher

Paste a resume and a job posting; get a match score, a semantic-similarity breakdown, and the exact
keywords the posting uses that your resume is missing.

**Live demo:** https://resumerank.onrender.com · **Author:** [Aarti Thakkar](https://github.com/thakkaraarti)

## How it works

1. Both documents are embedded with a Hugging Face **sentence-transformer** model
   (`all-MiniLM-L6-v2`) through the Inference API. Token-level outputs are mean-pooled into one
   384-dimension vector per document.
2. **Cosine similarity** between the two vectors gives the semantic fit — this catches meaning that
   literal keyword matching misses ("built chat over WebSockets" ≈ "real-time messaging experience").
3. A separate pass extracts unigrams and bigrams from the posting, strips stopwords, and checks each
   against the resume to produce **literal keyword coverage** — because ATS filters match literally.
4. Final score = `0.65 × semantic + 0.35 × keyword coverage`.

Resume PDFs are parsed server-side with `pdf-parse`, so you can upload the file directly.

## Stack

Node.js 20 · Express · Hugging Face Inference API · vanilla JS frontend (no build step) · Render

## Run locally

```bash
git clone https://github.com/thakkaraarti/resumerank.git
cd resumerank
npm install
cp .env.example .env        # add your free Hugging Face token
npm start                   # http://localhost:3000
```

Get a token at <https://huggingface.co/settings/tokens> — *Read* access is enough, and it's free.

# Deployment

Three options: Render is fastest to stand up, Railway has the better CLI, AWS is what most
enterprise teams run.

## Option 1 — Render (free tier)

1. Push this repo to GitHub.
2. On [Render](https://render.com) → **New → Web Service** → connect the repo.
3. Render reads `render.yaml` automatically. If you'd rather set it by hand:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
4. Add the environment variable `HF_TOKEN` with your Hugging Face token.
5. Deploy. First request after idle takes ~30s — free Render services sleep after 15 minutes.

## Option 2 — Railway

```bash
npm i -g @railway/cli
railway login
railway init
railway variables --set HF_TOKEN=your_token
railway up
railway domain          # generates a public *.up.railway.app URL
```

Railway detects Node from `package.json` and runs `npm start`; `railway.json` in this repo pins the
builder and restart policy. No cold starts on the hobby plan, unlike Render's free tier.

## Option 3 — AWS

### Static frontend on S3 + CloudFront

```bash
aws s3 mb s3://resumerank-web --region ap-south-1
aws s3 sync public/ s3://resumerank-web --delete --cache-control "public,max-age=300"
```

Keep **Block Public Access** on and serve the bucket through CloudFront with an
**Origin Access Control** rather than a public bucket policy:

```bash
aws cloudfront create-distribution \
  --origin-domain-name resumerank-web.s3.ap-south-1.amazonaws.com \
  --default-root-object index.html
```

Then point the frontend's `fetch` calls at the deployed API URL and add that CloudFront domain to
the API's CORS allowlist.

### API on Elastic Beanstalk

```bash
pip install awsebcli
eb init -p node.js-20 resumerank --region ap-south-1
eb create resumerank-env --instance-type t3.micro --single
eb setenv HF_TOKEN=your_token
eb deploy
```

`--single` skips the load balancer so a demo stays inside the free tier. Beanstalk injects `PORT`,
which the server already reads.

### API as a container (App Runner / ECS Fargate)

A `Dockerfile` is included.

```bash
aws ecr create-repository --repository-name resumerank
docker build -t resumerank .
docker tag resumerank:latest <acct>.dkr.ecr.ap-south-1.amazonaws.com/resumerank:latest
aws ecr get-login-password | docker login --username AWS --password-stdin <acct>.dkr.ecr.ap-south-1.amazonaws.com
docker push <acct>.dkr.ecr.ap-south-1.amazonaws.com/resumerank:latest
```

Point **App Runner** at that image for the simplest managed option, or an **ECS Fargate** service
behind an ALB when you need VPC networking.

### Secrets

Keep API keys in **AWS Secrets Manager** or SSM Parameter Store and grant the task an IAM role that
can read just that secret — never bake keys into the image or commit a `.env`.

```bash
aws secretsmanager create-secret --name resumerank/api-keys \
  --secret-string '{"HF_TOKEN":"hf_xxx"}'
```

### Storing uploaded resumes on S3

The app stores nothing by default. If you add history, write each upload privately and encrypted:

```bash
aws s3 cp resume.pdf s3://resumerank-uploads/users/$USER_ID/resume.pdf --sse AES256 --acl private
```

Scope the IAM role to `s3:PutObject`/`s3:GetObject` on `arn:aws:s3:::resumerank-uploads/users/*`,
and set a lifecycle rule to expire objects after 30 days — resumes are personal data.

## API

| Method | Route | Body | Returns |
|---|---|---|---|
| `POST` | `/api/match` | `{ resume, jd }` | score, semantic %, coverage %, missing/matched keywords |
| `POST` | `/api/extract-pdf` | multipart `file` | `{ text }` |
| `GET` | `/api/health` | — | service + model status |

## Notes

- The free Inference API cold-starts; the server retries with `wait_for_model` up to 4 times.
- Inputs are truncated to 8,000 characters before embedding.
- Nothing is stored — documents live in memory for the duration of the request only.
