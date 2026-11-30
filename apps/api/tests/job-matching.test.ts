import assert from "node:assert/strict";
import test from "node:test";
import { rankVacancies, type JobMatchScope, type VacancyCandidate } from "../src/job-matching.js";

const scope: JobMatchScope = {
  jobTitles: ["Recruitment Coordinator"],
  keywords: ["recruitment", "candidate sourcing"],
  locations: ["Remote"],
  workModes: ["remote"],
  employmentTypes: ["full-time"],
  excludedEmployers: ["Blocked Employer"],
  approvedSources: ["partner-board"],
  minimumSalary: 30000,
  salaryCurrency: "INR"
};

function vacancy(overrides: Partial<VacancyCandidate> = {}): VacancyCandidate {
  return {
    id: "vacancy-1",
    source_key: "partner-board",
    title: "Recruitment Coordinator",
    employer_name: "Good Employer",
    location: null,
    work_mode: "remote",
    employment_type: "full-time",
    description: "Recruitment and candidate sourcing role",
    keywords: ["recruitment", "candidate sourcing"],
    salary_min: "35000",
    salary_currency: "INR",
    job_url: "https://jobs.example/1",
    source_verified_at: new Date(),
    ...overrides
  };
}

test("matching ranks vacancies that satisfy all hard applicant filters", () => {
  const matches = rankVacancies(scope, [vacancy()]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].score, 90);
  assert.ok(matches[0].reasons.length >= 4);
});

test("matching excludes sources not explicitly approved by applicant", () => {
  assert.equal(rankVacancies(scope, [vacancy({ source_key: "unknown-board" })]).length, 0);
});

test("matching excludes employers on the applicant exclusion list", () => {
  assert.equal(rankVacancies(scope, [vacancy({ employer_name: "Blocked Employer Ltd" })]).length, 0);
});

test("matching requires salary currency and minimum salary when configured", () => {
  assert.equal(rankVacancies(scope, [vacancy({ salary_min: "50000", salary_currency: "USD" })]).length, 0);
  assert.equal(rankVacancies(scope, [vacancy({ salary_min: "25000" })]).length, 0);
  assert.equal(rankVacancies(scope, [vacancy({ salary_min: null, salary_currency: null })]).length, 0);
});

test("matching rejects wrong role, location, work mode and employment type", () => {
  const rejected = [
    vacancy({ title: "Warehouse Assistant" }),
    vacancy({ location: "London", work_mode: "on_site" }),
    vacancy({ work_mode: "on_site" }),
    vacancy({ employment_type: "contract" })
  ];
  assert.equal(rankVacancies(scope, rejected).length, 0);
});

test("remote preference can match remote vacancies without a physical location string", () => {
  const matches = rankVacancies(scope, [vacancy({ location: null, work_mode: "remote" })]);
  assert.equal(matches.length, 1);
});

test("matching results are sorted by score and never invent missing fields", () => {
  const broadScope: JobMatchScope = { ...scope, minimumSalary: undefined, salaryCurrency: undefined, keywords: [] };
  const lower = vacancy({ id: "vacancy-2", title: "Recruitment Coordinator Assistant", work_mode: "remote", employment_type: "full-time" });
  const higher = vacancy({ id: "vacancy-1", title: "Recruitment Coordinator", work_mode: "remote", employment_type: "full-time" });
  const matches = rankVacancies(broadScope, [lower, higher]);
  assert.equal(matches[0].vacancy.id, "vacancy-1");
  assert.equal(matches[0].vacancy.job_url, "https://jobs.example/1");
});
