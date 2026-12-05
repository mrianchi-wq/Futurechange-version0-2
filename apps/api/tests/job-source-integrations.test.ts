import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRemotiveJobs, searchRemotiveJobs } from "../src/job-source-integrations.js";

test("Remotive adapter accepts valid HTTPS vacancies and removes unsafe or duplicate records", () => {
  const jobs = normalizeRemotiveJobs({ jobs: [
    { id: 1, title: "Support Specialist", company_name: "Example", url: "https://example.com/jobs/1", job_type: "full_time" },
    { id: 1, title: "Duplicate", company_name: "Example", url: "https://example.com/jobs/2" },
    { id: 2, title: "Unsafe", company_name: "Example", url: "javascript:alert(1)" },
    { id: 3, title: "", company_name: "Example", url: "https://example.com/jobs/3" }
  ] });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.title, "Support Specialist");
  assert.equal(jobs[0]?.candidate_required_location, "Remote");
});

test("Remotive adapter calls only its fixed HTTPS endpoint and encodes the search term", async () => {
  let requested = "";
  const jobs = await searchRemotiveJobs("customer service", {
    fetchImpl: async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({ jobs: [
        { id: 10, title: "Customer Support", company_name: "Acme", url: "https://acme.example/jobs/10" }
      ] }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  assert.match(requested, /^https:\/\/remotive\.com\/api\/remote-jobs\?/);
  assert.match(requested, /search=customer\+service/);
  assert.equal(jobs.length, 1);
});

test("Remotive adapter rejects failed upstream responses", async () => {
  await assert.rejects(
    searchRemotiveJobs("admin", { fetchImpl: async () => new Response("unavailable", { status: 503 }) }),
    /HTTP 503/
  );
});
