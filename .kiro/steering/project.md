# DevFlow v2: Change-to-Incident Correlation Platform

## 1. Project Overview

**DevFlow v2** is a self-hostable platform designed to identify code changes that are most likely associated with production incidents.

Modern software applications are frequently updated through code commits, pull requests, and CI/CD deployments. Sometimes, a deployment introduces bugs, increases application latency, or causes unexpected errors. Identifying which recent change is related to an incident can require engineers to manually investigate multiple systems.

DevFlow automates this investigation by collecting GitHub events, monitoring application metrics, detecting anomalies, and correlating incidents with recent code changes.

It ranks potential causes using a transparent scoring algorithm and uses a Large Language Model (LLM) to generate an evidence-based explanation.

The platform provides a real-time dashboard where engineers can monitor application health, investigate incidents, examine suspicious deployments, and understand the evidence behind each recommendation.

**Core idea:** Instead of manually searching through code changes, deployments, and monitoring data, engineers receive an automatically generated, evidence-supported list of potential causes.

---

## 2. Problem Statement

Software development teams generally use different tools for:

- Code management and pull requests.
- Continuous integration and deployment.
- Application monitoring and performance tracking.
- Incident reporting and investigation.

When an application starts producing errors after a deployment, engineers must manually investigate several questions:

1. What changed recently?
2. Which application service is affected?
3. Did a recent deployment introduce the problem?
4. Which code change is most likely associated with the incident?
5. What evidence supports that conclusion?

This investigation can consume the first 15–30 minutes of an incident.

DevFlow aims to reduce this manual investigation by automatically connecting production anomalies with recent code changes and presenting ranked suspects with supporting evidence.

### Existing Challenges

- Information is distributed across multiple tools.
- Identifying suspicious deployments requires manual investigation.
- Monitoring systems detect anomalies but do not necessarily identify the related code changes.
- Multiple deployments can make root-cause investigation difficult.
- Engineers may spend significant time collecting and interpreting evidence.

### Proposed Solution

DevFlow integrates code-change information, deployment events, and application metrics into one platform.

It detects abnormal application behaviour, identifies relevant recent changes, calculates their correlation scores, and generates an evidence-grounded incident explanation.

---

## 3. Project Objectives

The main objectives are:

1. **Reliable Event Ingestion:** Collect GitHub events without losing or duplicating processed events.
2. **Anomaly Detection:** Identify unusual changes in application error rates and response latency.
3. **Change-to-Incident Correlation:** Rank recent deployments and code changes according to their relationship with detected incidents.
4. **Explainable Results:** Display the individual factors contributing to each suspect's score.
5. **AI-Based Investigation:** Generate structured incident explanations using retrieved evidence.
6. **Real-Time Monitoring:** Display incidents, deployments, service health, and suspect rankings on a live dashboard.
7. **Performance Evaluation:** Measure ingestion throughput, detection quality, correlation accuracy, and AI contribution.

### Non-Goals

DevFlow is not intended to:

- Prove the actual root cause of every incident.
- Replace complete observability platforms or on-call paging systems.
- Provide a complete multi-cloud enterprise infrastructure.
- Guarantee that an AI-generated diagnosis is always correct.

**Important distinction:** Correlation does not prove causation. DevFlow ranks likely suspects based on available evidence.

---

## 4. Real-World Working Scenario

Consider an online payment application consisting of multiple services.

### Step 1: Code Change

A developer modifies the payment service and merges a pull request into the GitHub repository.

### Step 2: Deployment

The CI/CD pipeline successfully deploys the updated application.

DevFlow receives the deployment event through a GitHub webhook.

### Step 3: Anomaly Occurs

A few minutes later, the payment service starts experiencing an increase in failed requests.

For example:

- Normal error rate: 0.4%
- Observed error rate: 7%

### Step 4: Anomaly Detection

DevFlow's anomaly detector identifies the unusual increase in the error rate.

It records:

- Affected service.
- Metric responsible for the anomaly.
- Anomaly onset time.
- Normal baseline.
- Observed metric value.
- Evidence window.

### Step 5: Correlation Engine

The correlation engine examines recent deployments and code changes.

It identifies the recently merged payment-service pull request as a potential suspect because:

- It was deployed shortly before the anomaly.
- Its modified files belong to the payment service.
- It contains a database migration.
- Its deployment is temporally close to the incident.

The engine assigns a score to each candidate and ranks them.

### Step 6: AI Investigation

The AI copilot receives the ranked suspects, deployment information, and anomaly evidence.

It generates a structured explanation describing what happened, which change appears most relevant, why it was ranked highly, and what information remains unknown.

### Step 7: Dashboard Update

The dashboard receives the incident update through WebSockets.

The engineer can immediately view the anomaly, deployment timeline, suspect ranking, and AI-generated investigation summary.

---

## 5. Core System Modules

### 5.1 GitHub Webhook Ingestion

This module collects events from GitHub.

Supported event categories:

- Pull requests.
- Pushes.
- Check runs.
- Deployments.

#### Working

1. A developer performs an action in GitHub.
2. GitHub sends a webhook request to DevFlow.
3. The backend verifies the webhook signature.
4. The event is converted into a common internal format.
5. The event is added to a processing queue.
6. Background workers process and store it.

#### Reliability Mechanisms

**HMAC-SHA256 Verification**

Every webhook request is verified using the configured GitHub webhook secret. Constant-time comparison is used to avoid timing-based signature comparison issues.

**Idempotency**

GitHub provides an `X-GitHub-Delivery` identifier.

DevFlow stores this identifier with a unique database constraint. If the same webhook is received again, it is acknowledged and ignored.

**Queue Processing**

Redis and BullMQ manage asynchronous event processing.

They provide:

- Retry mechanisms.
- Exponential backoff and jitter.
- Failed-job handling.
- Dead-letter queue support.
- Event replay.

**Duplicate Prevention**

Incident creation uses a deterministic key based on the affected service and anomaly window.

This prevents repeated processing from creating duplicate incidents.

#### Reliability Test

Replay the same webhook 1,000 times, including while terminating workers during processing.

Expected result:

- Exactly one stored event.
- Exactly one corresponding incident.

---

### 5.2 Application Anomaly Detection

This module identifies abnormal behaviour in application metrics.

The detector monitors:

- Error rate.
- P95 response latency.

It reads metric time series from TimescaleDB.

#### Detection Approach

DevFlow uses a rolling baseline with robust statistical measures.

A suitable implementation uses the median and Median Absolute Deviation (MAD).

The median provides a measure of normal behaviour, while MAD measures the variability of the observations.

This approach is less sensitive to previous spikes than a simple mean and standard deviation.

#### Expected Output

When an anomaly is detected, the service returns:

- Anomaly score.
- Affected service.
- Affected metric.
- Anomaly onset timestamp.
- Baseline value.
- Observed value.
- Evidence window.

#### Why a Separate Detector Service?

The detector is implemented as a separate gRPC service.

This provides:

- Independent scaling.
- Clear communication between services.
- Flexibility to use different programming languages.
- Easier performance benchmarking.

The initial implementation should use the main backend language. A C++, Go, or Rust implementation should only be considered if benchmarking demonstrates a meaningful performance improvement.

---

### 5.3 Change-to-Incident Correlation Engine

This is the central and most important component of DevFlow.

An anomaly detector can identify that something is wrong, but it does not necessarily identify which recent code change is associated with the problem.

The correlation engine addresses this limitation.

When an anomaly occurs, the engine examines deployments within a configurable lookback window.

**Default lookback window: 2 hours.**

Every deployment in that period becomes a candidate suspect.

The engine calculates a score between 0 and 1 using five weighted signals.

#### A. Temporal Proximity — Weight: 0.35

Measures how close a deployment occurred to the anomaly onset.

A deployment immediately before an anomaly receives a higher temporal score than an older deployment.

Formula:

\[
S_{\text{temporal}}=e^{-\Delta t/\tau}
\]

Where:

- \(\Delta t\) = Time between deployment and anomaly onset.
- \(\tau\) = Decay constant.
- Default \(\tau\) = 15 minutes.

#### B. Service Overlap — Weight: 0.30

Measures how closely the modified files are associated with the affected service.

For example, if the payment service experiences an anomaly and a deployment modifies files inside the `payments/` directory, that deployment receives a higher service-overlap score.

The mapping is maintained through a configuration file:

`services.yaml`

#### C. Change Risk — Weight: 0.15

Evaluates the risk associated with a code change.

Factors include:

- Number of modified lines.
- Database migrations.
- Configuration modifications.
- Failed CI checks.
- Skipped CI checks.

Changes involving migrations or configuration modifications may receive higher risk scores.

#### D. Blast Radius — Weight: 0.10

Evaluates the relationship between the changed service and the affected service.

For example, if the payment service depends on the database service, a change to the database service may affect the payment service.

This relationship is maintained through a service dependency map.

#### E. Historical Information — Weight: 0.10

Considers previous incidents or rollbacks associated with:

- The same developer.
- Similar code paths.
- The same services.

This information helps identify patterns from previous incidents.

#### Final Correlation Score

The final score is calculated using:

\[
S=\sum_{i=1}^{5}w_i s_i
\]

Where:

- \(w_i\) = Weight assigned to each signal.
- \(s_i\) = Normalized score of that signal.

The default weights are:

| Signal | Weight |
|---|---:|
| Temporal proximity | 0.35 |
| Service overlap | 0.30 |
| Change risk | 0.15 |
| Blast radius | 0.10 |
| Historical information | 0.10 |
| **Total** | **1.00** |

#### Example

Suppose a payment-service deployment occurred six minutes before an anomaly.

The deployment:

- Occurred shortly before the incident.
- Modified files belonging to the payment service.
- Included a database migration.
- Affected a downstream dependency.
- Has some historical association with previous incidents.

The engine calculates the individual contributions and produces a final correlation score.

For example:

\[
S=0.31+0.30+0.12+0.05+0.03=0.81
\]

The dashboard displays the score along with its individual contributions.

This makes the ranking transparent rather than treating it as a black-box prediction.

---

### 5.4 AI Incident Copilot

The AI copilot generates a structured explanation of an incident using evidence retrieved from DevFlow.

**Important design principle:** The LLM explains the evidence; it does not independently decide the suspect ranking.

#### Working Pipeline

**Step 1: Evidence Retrieval**

The system retrieves:

- Top-ranked suspects.
- Correlation score breakdowns.
- Pull request descriptions and relevant code diffs.
- Deployment timeline.
- Anomaly evidence.
- Relevant logs from the incident window.

**Step 2: LLM Processing**

The retrieved evidence is provided to the LLM with instructions to generate a structured JSON response.

**Step 3: Citation Validation**

Every cited event or commit ID is checked against the retrieved evidence.

If the LLM references an unknown ID, the response is rejected or marked as unverified.

**Step 4: Dashboard Display**

The validated summary is stored and displayed alongside the deterministic suspect ranking.

#### Expected AI Output

```json
{
  "summary": "The payment service experienced an increase in errors after a recent deployment.",
  "likely_cause": {
    "suspect_id": "evt_123",
    "reasoning": "The deployment occurred shortly before the anomaly and modified payment-service files."
  },
  "evidence": [
    {
      "claim": "The deployment occurred before the anomaly.",
      "cites": ["evt_123", "anom_9"]
    }
  ],
  "confidence": "medium",
  "unknowns": [
    "No additional logs were available for verification."
  ],
  "next_steps": [
    "Inspect the recent database migration."
  ]
}
```

The AI must communicate uncertainty when the available evidence is insufficient.

It should never present a suspected cause as a confirmed root cause without supporting evidence.

#### AI Evaluation

Run at least 20 simulated incidents with known causes.

Compare:

1. Correlation engine alone.
2. Correlation engine combined with AI explanations.

Measure:

- Top-1 accuracy.
- Top-3 accuracy.
- Invalid citation rate.
- Improvement in diagnosis accuracy.

This determines whether the AI feature actually improves investigation quality.

---

### 5.5 Real-Time Dashboard and Analytics

The frontend provides a centralized interface for monitoring and investigating incidents.

#### Main Dashboard Sections

**1. Overview**

Displays:

- Total monitored services.
- Current service health.
- Active incidents.
- Recent deployments.
- Error-rate trends.
- P95 latency trends.

**2. Incident Management**

Displays:

- Incident history.
- Active and resolved incidents.
- Affected services.
- Incident timestamps.
- Incident status.

**3. Suspect Ranking**

Displays:

- Potentially related deployments.
- Pull request information.
- Final correlation score.
- Individual scoring contributions.
- Ranking of suspicious changes.

**4. AI Investigation**

Displays:

- Incident summary.
- Likely suspect.
- Supporting evidence.
- Confidence level.
- Unknown information.
- Suggested investigation steps.

**5. Deployment Timeline**

Displays deployments and incidents in chronological order.

**6. Dead-Letter Queue**

Displays failed events and provides an option to replay them.

**7. Analytics**

Reports four DORA-style metrics:

- Deployment frequency.
- Change failure rate.
- PR review time.
- Incident resolution time.

Users can filter analytics by repository and date range.

#### Real-Time Updates

WebSockets are used to push updates to connected dashboards.

When a new event, anomaly, or incident is processed, the dashboard updates without requiring a page refresh.

---

## 6. System Architecture

The platform follows a modular architecture.

### Main Components

1. GitHub — source of code-change and deployment events.
2. Ingestion API — receives and verifies webhooks.
3. Redis/BullMQ — manages asynchronous processing.
4. Background Workers — normalize and process events.
5. PostgreSQL — stores relational application data.
6. TimescaleDB — stores application metric time series.
7. Anomaly Detector — detects abnormal metric behaviour.
8. Correlation Engine — ranks potential causes.
9. LLM Copilot — generates evidence-based explanations.
10. REST and WebSocket API — communicates with the frontend.
11. Next.js Dashboard — displays monitoring and investigation results.
12. Simulator — generates application metrics, faults, and labeled scenarios.

### Architecture Flow

```text
                 GitHub
                    |
                 Webhooks
                    |
                    v
              Ingestion API
                    |
          HMAC Verification
                    |
              Idempotency
                    |
                    v
              Redis / BullMQ
                    |
                    v
             Background Workers
                    |
             PostgreSQL
             (Events and
              Incidents)
                    |
                    |
Simulator           |
    |               |
    v               |
TimescaleDB         |
    |               |
    v               |
Anomaly Detector   |
    |               |
    +-------+-------+
            |
            v
      Correlation Engine
            |
       Ranked Suspects
            |
            v
        LLM Copilot
            |
            v
      REST + WebSocket
            |
            v
      Next.js Dashboard
```

### Data Flow

1. GitHub sends an event to the ingestion API.
2. The API verifies and deduplicates the event.
3. The event is added to the Redis queue.
4. Workers process and store the event.
5. Application metrics are stored in TimescaleDB.
6. The anomaly detector identifies unusual metric behaviour.
7. The correlation engine retrieves relevant deployments and calculates suspect scores.
8. The AI copilot generates an evidence-grounded explanation.
9. The API publishes updates through WebSockets.
10. The dashboard displays the updated incident information.

---

## 7. Database Design

The project uses PostgreSQL with TimescaleDB.

| Table | Important Fields | Purpose |
|---|---|---|
| repositories | id, github_id, name | Connected repositories |
| services | id, repo_id, name, path_patterns, depends_on | Service mapping and dependencies |
| events | id, delivery_id, type, repo_id, actor, occurred_at, payload | Normalized GitHub events |
| deployments | id, event_id, service_id, sha, status, started_at, finished_at | Deployment history |
| metrics | time, service_id, name, value | Application metric time series |
| anomalies | id, service_id, metric, score, onset_at, evidence | Detector output |
| incidents | id, dedupe_key, service_id, status, opened_at, resolved_at | Incident lifecycle |
| suspects | id, incident_id, event_id, score, breakdown | Ranked code changes |
| summaries | id, incident_id, json, validated, model | AI-generated summaries |
| dead_letters | id, event_id, error, attempts, failed_at | Failed events |
| users | id, github_id, role | User authentication |
| memberships | user and repository relationships | Access management |

### Important Constraints

Two unique constraints are especially important:

- `events.delivery_id`
- `incidents.dedupe_key`

These ensure that repeated webhook deliveries and processing retries do not create duplicate records.

---

## 8. Simulator and Dataset Generation

A simulator is an essential part of DevFlow because the platform needs application traffic, incidents, and known causes for testing.

The initial project does not require real production traffic.

Instead, a controlled simulation environment generates application metrics and fault scenarios.

### Simulator Components

**1. Demo Application**

A small application containing multiple services, such as:

- Payment service.
- User service.
- Order service.
- Database service.

**2. Metrics Generator**

Generates normal application behaviour, including:

- Response latency.
- Error rates.
- Metric fluctuations.
- Normal traffic variations.

**3. Fault Injector**

Introduces controlled faults into the application.

Required scenarios include:

| Scenario | Description |
|---|---|
| Bad deployment | A code change introduces application errors |
| Slow database query | Database operations increase response latency |
| Configuration error | Incorrect configuration causes service failures |
| Dependency failure | An upstream service becomes unavailable |
| Harmless deployment | A deployment occurs without causing an incident |
| Competing deployments | Multiple deployments occur close to the incident |

**4. Ground-Truth Generator**

Stores the actual cause of each simulated incident.

For every scenario, the ground-truth file records:

- Actual fault type.
- Causal deployment or service, where applicable.
- Affected service.
- Expected anomaly.
- Scenario information.

This information is used only for evaluation and must not be exposed to the anomaly detector or correlation engine as an input.

### Example Dataset Structure

```text
simulator/
    data/
        metrics.csv
        deployments.csv
        incidents.json
        ground_truth.json
        services.yaml
        dependency-map.yaml
```

### Dataset Purpose

| Dataset | Used By |
|---|---|
| metrics.csv | Anomaly detector |
| deployments.csv | Correlation engine |
| incidents.json | Incident processing |
| ground_truth.json | Evaluation scripts |
| services.yaml | Service-overlap scoring |
| dependency-map.yaml | Blast-radius scoring |

### Evaluation Dataset

The project should contain at least 20 labeled simulated incidents, including harmless deployments and decoy changes.

The simulator should clearly document its limitations. Simulated results should not be presented as production performance.

---

## 9. API Design

The backend exposes REST APIs and a WebSocket interface.

| Endpoint | Purpose |
|---|---|
| POST /webhooks/github | Receive signed GitHub events |
| GET /incidents | List incidents |
| GET /incidents/:id | Retrieve incident details, suspects, and summary |
| GET /deployments?repo=&from=&to= | Retrieve deployment history |
| GET /analytics?repo=&from=&to= | Retrieve analytics |
| POST /dlq/:id/replay | Replay a failed event |
| POST /incidents/:id/summarize | Regenerate an AI summary |
| WS /stream | Push events, incident updates, and health changes |

WebSocket connections authenticate using JWT.

Users subscribe to repositories they are authorized to access.

---

## 10. Technology Stack

| Layer | Technology | Purpose |
|---|---|---|
| Frontend | Next.js | Web application |
| Language | TypeScript | Type safety |
| Styling | Tailwind CSS | UI development |
| Charts | Recharts | Metric visualization |
| Data Fetching | TanStack Query | API data management |
| Backend | NestJS | REST APIs and application logic |
| Queue | Redis + BullMQ | Background processing |
| Database | PostgreSQL | Relational data |
| Time-Series Database | TimescaleDB | Application metrics |
| Detector Communication | gRPC | Detector service communication |
| AI | LLM API | Incident explanation |
| Authentication | GitHub OAuth + JWT | User authentication |
| Infrastructure | Docker Compose | Local development |
| CI/CD | GitHub Actions | Automated testing and builds |
| Deployment | Fly.io or AWS | Application hosting |
| Observability | OpenTelemetry, Prometheus, Grafana | Monitoring DevFlow itself |
| Testing | Jest/Vitest, Testcontainers, Playwright, k6 | Quality and performance testing |

---

## 11. Security Requirements

Security is important because DevFlow processes repository information, deployment events, and application logs.

The system should implement:

1. HMAC verification for every GitHub webhook.
2. Secure storage of secrets and credentials.
3. Role-based access checks on API endpoints.
4. Authentication for WebSocket subscriptions.
5. Secret and token redaction before storing or forwarding logs.
6. Protection against prompt injection through pull request descriptions and log content.
7. Rate limiting on the public webhook endpoint.

PR descriptions, code changes, and logs must be treated as untrusted input when sent to an LLM.

They must never be allowed to override the system's instructions.

---

## 12. Testing and Quality Assurance

Testing is required to verify that each component works correctly and that the complete system behaves reliably.

### Unit Testing

Test individual components:

- Webhook signature verification.
- Event normalization.
- Idempotency logic.
- Correlation scoring functions.
- Anomaly detection calculations.
- AI citation validation.

### Integration Testing

Verify communication between:

- Webhook API and Redis queue.
- Queue workers and PostgreSQL.
- Metrics storage and anomaly detector.
- Detector and correlation engine.
- Backend and dashboard.

Test retry and dead-letter queue behaviour.

### Chaos Testing

Terminate background workers during event processing.

Verify that events are neither lost nor duplicated.

### End-to-End Testing

Use Playwright to simulate a complete incident and verify that the dashboard displays the incident and its investigation information live.

### Load Testing

Use k6 to measure:

- Webhook throughput.
- Queue processing delay.
- API response latency.
- System behaviour under sustained traffic.

---

## 13. Performance and Evaluation Metrics

The project should report actual measured performance rather than assumed results.

| Metric | Evaluation Method |
|---|---|
| Ingestion throughput | Events processed per second |
| Ingestion latency | P95 processing latency |
| Duplicate incidents | Replay 1,000 webhook deliveries; expected duplicates: 0 |
| Detector speed | Points processed per second |
| Detection quality | Precision and recall on injected faults and decoys |
| Correlation accuracy | Top-1 and Top-3 accuracy on 20+ labeled incidents |
| AI improvement | Compare diagnosis accuracy with and without LLM explanations |
| Citation reliability | Invalid citation rate |
| Dashboard freshness | Time between event receipt and WebSocket delivery |

### Important Evaluation Comparison

The correlation engine should first be evaluated without AI.

Then evaluate the combined correlation and AI system.

This helps determine whether the AI copilot actually improves diagnosis rather than simply generating explanations.

---

## 14. Eight-Week Development Roadmap

| Week | Development Tasks |
|---|---|
| Week 1 | Repository setup, database schema, GitHub App, webhook ingestion, HMAC verification, Docker Compose |
| Week 2 | Redis/BullMQ, idempotency, retries, dead-letter queue, replay testing |
| Week 3 | Simulator, metrics storage, TimescaleDB, dashboard foundation |
| Week 4 | Anomaly detector, gRPC service, performance benchmarks |
| Week 5 | Correlation engine, score breakdowns, WebSocket updates |
| Week 6 | LLM copilot, structured output, citation validation, evaluation dataset |
| Week 7 | Analytics, authentication, roles, observability, load testing |
| Week 8 | Deployment, README, architecture diagram, benchmark results, demo video |

### Development Priority

If development time becomes limited, reduce scope in this order:

1. Analytics features.
2. Role complexity.
3. Optional C++ implementation of the detector.

Do not remove:

- Idempotency testing.
- The correlation engine.
- AI evaluation.

---

## 15. Suggested Repository Structure

```text
devflow/
│
├── apps/
│   ├── web/
│   │   └── Next.js dashboard
│   │
│   ├── api/
│   │   └── REST, WebSocket and webhook ingestion
│   │
│   └── worker/
│       └── Queue consumers and correlation engine
│
├── services/
│   └── detector/
│       └── gRPC anomaly detector
│
├── simulator/
│   ├── demo-app/
│   ├── metrics-generator/
│   ├── fault-injector/
│   └── ground-truth/
│
├── eval/
│   ├── labeled-incidents/
│   ├── correlation-evaluation/
│   └── ai-evaluation/
│
├── infra/
│   ├── docker-compose.yml
│   ├── database/
│   └── deployment/
│
├── docs/
│   ├── architecture.md
│   ├── design-decisions.md
│   └── benchmarks.md
│
└── README.md
```

---

## 16. Final Demonstration

The final demonstration should show one complete incident investigation.

### Demonstration Flow

1. A developer creates and merges a pull request affecting the payment service.
2. The CI/CD pipeline deploys the changes.
3. DevFlow receives the deployment webhook.
4. The simulator introduces an application fault.
5. The application error rate increases.
6. The anomaly detector identifies the abnormal behaviour.
7. The correlation engine ranks recent deployments.
8. The AI copilot generates an evidence-based explanation.
9. The dashboard displays the incident, metric graph, deployment timeline, and ranked suspects.
10. The engineer investigates the highest-ranked suspect.

A short, approximately two-minute demonstration video should be published on GitHub.

---

## 17. Limitations

The project has several limitations that must be acknowledged:

1. **Correlation is not causation:** A high correlation score does not prove that a deployment caused an incident.
2. **Simulated incidents:** Accuracy measured using injected faults may be higher than performance on real production incidents.
3. **Multiple deployments:** Two changes deployed close together can be difficult to distinguish.
4. **Manual service mapping:** The initial implementation requires a manually maintained mapping between code paths and services.
5. **AI limitations:** The LLM can produce incorrect explanations, especially when evidence is incomplete.
6. **Historical data dependency:** Historical scoring becomes more useful as the platform accumulates incident and rollback information.

---

## 18. Future Scope

The platform can be extended in several directions:

### 1. Real Production Data

Integrate real application metrics, deployment histories, and incident records to evaluate the platform under actual production conditions.

### 2. Automatic Service Mapping

Learn relationships between code ownership, repository paths, and application services automatically.

### 3. Slack and PagerDuty Integration

Collect incident discussions and alert information to provide additional investigation evidence.

### 4. Rollback Recommendations

Suggest a possible rollback when a deployment is strongly associated with an incident. Any rollback action should require appropriate human authorization.

### 5. Adaptive Correlation Weights

Adjust correlation weights using historical incident feedback and measured evaluation results.

### 6. Improved Anomaly Detection

Explore more advanced statistical and machine-learning methods for identifying complex application behaviour.

### 7. Scalability

For larger deployments, partition queues by repository, shard metric data, add database read replicas, and consider Kafka if throughput requirements justify it.

---

## 19. Expected Project Outcomes

By completing DevFlow v2, the project should deliver:

- A reliable GitHub webhook ingestion pipeline.
- An asynchronous event-processing system with retry and dead-letter handling.
- A rolling-baseline anomaly detection service.
- An explainable change-to-incident correlation algorithm.
- An evidence-grounded AI incident copilot.
- A real-time application monitoring dashboard.
- A labeled fault-injection simulator.
- Quantitative evaluation of detection, correlation, and AI performance.

The main technical contribution is the integration of reliable event processing, statistical anomaly detection, deterministic correlation scoring, and evidence-grounded AI into a single self-hostable incident investigation platform.

---

## 20. Resume-Oriented Project Summary

**DevFlow v2 – Change-to-Incident Correlation Platform**

Developed a self-hostable incident investigation platform that correlates application anomalies with recent GitHub code changes and deployments. Implemented reliable webhook ingestion, statistical anomaly detection, an explainable weighted correlation engine, and an LLM-based incident copilot with citation validation. Built a real-time dashboard for monitoring application health, investigating incidents, and visualizing ranked suspects.

### Potential Resume Bullet Points

- Built a reliable GitHub webhook ingestion pipeline using NestJS, Redis/BullMQ, and PostgreSQL with HMAC verification, idempotent processing, retries, and dead-letter handling.
- Designed an explainable correlation engine using five weighted signals to rank code changes associated with application incidents.
- Implemented a gRPC-based anomaly detection service for identifying abnormal error-rate and P95 latency patterns.
- Developed an evidence-grounded LLM incident copilot with structured outputs and citation validation.
- Built a real-time monitoring dashboard using Next.js, TypeScript, and WebSockets.

**Note:** Add throughput, accuracy, latency, and evaluation figures to these bullets only after measuring them.

---

## 21. Interview Preparation

| Interview Question | Main Explanation |
|---|---|
| How do you prevent duplicate incidents? | Unique webhook delivery IDs, deterministic incident keys, and idempotent processing. |
| Why use a queue? | To acknowledge webhooks quickly, handle traffic bursts, retry failures, and isolate unsuccessful events. |
| Why use median and MAD? | They are robust to outliers and prevent previous spikes from distorting the baseline. |
| Why use a weighted correlation algorithm? | It provides a transparent and measurable ranking based on multiple independent signals. |
| Why use an LLM? | To explain retrieved evidence in a structured and readable form. |
| How do you make AI output trustworthy? | Validate citations, restrict the model to retrieved evidence, and evaluate its output against labeled incidents. |
| What if the AI is wrong? | Display deterministic rankings separately and allow low-confidence results with explicit unknowns. |
| How can the system scale? | Partition queues by repository, shard metrics, add read replicas, and consider Kafka at higher throughput. |
| Why not simply use an existing observability platform? | Existing platforms operate at a much larger scale. DevFlow is a lightweight, self-hostable project focused on explainable change-to-incident correlation. |

---

# Final Project Definition

**DevFlow v2 is a self-hostable, real-time incident investigation platform that detects application anomalies, correlates them with recent software deployments using an explainable scoring algorithm, and generates evidence-grounded AI explanations to help developers investigate production incidents faster.**