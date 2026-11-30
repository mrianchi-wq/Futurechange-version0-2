export type JobMatchScope = {
  jobTitles: string[];
  keywords: string[];
  locations: string[];
  workModes: string[];
  employmentTypes: string[];
  excludedEmployers: string[];
  approvedSources: string[];
  minimumSalary?: number;
  salaryCurrency?: string;
};

export type VacancyCandidate = {
  id: string;
  source_key: string;
  title: string;
  employer_name: string;
  location: string | null;
  work_mode: string;
  employment_type: string;
  description: string;
  keywords: string[];
  salary_min: string | number | null;
  salary_currency: string | null;
  job_url: string;
  source_verified_at: Date | string;
};

export type RankedJobMatch = {
  vacancy: VacancyCandidate;
  score: number;
  reasons: string[];
};

const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase("en");

function containsAny(haystack: string, needles: string[]): string[] {
  const normalized = normalize(haystack);
  return needles.filter(needle => normalized.includes(normalize(needle)));
}

export function rankVacancies(scope: JobMatchScope, candidates: VacancyCandidate[]): RankedJobMatch[] {
  const approvedSources = new Set(scope.approvedSources);
  const excludedEmployers = scope.excludedEmployers.map(normalize);
  const titles = scope.jobTitles.filter(Boolean);
  const keywords = scope.keywords.filter(Boolean);
  const locations = scope.locations.filter(Boolean);
  const employmentTypes = scope.employmentTypes.map(normalize);
  const workModes = scope.workModes.map(normalize);

  const matches: RankedJobMatch[] = [];
  for (const vacancy of candidates) {
    if (!approvedSources.has(vacancy.source_key)) continue;
    if (excludedEmployers.some(name => normalize(vacancy.employer_name).includes(name))) continue;
    if (workModes.length && !workModes.includes(normalize(vacancy.work_mode))) continue;
    if (employmentTypes.length && !employmentTypes.includes(normalize(vacancy.employment_type))) continue;

    const titleHits = containsAny(vacancy.title, titles);
    if (titles.length && titleHits.length === 0) continue;

    const locationText = vacancy.location ?? "";
    const locationHits = containsAny(locationText, locations);
    const remoteRequested = locations.some(location => normalize(location) === "remote");
    if (locations.length && locationHits.length === 0 && !(remoteRequested && normalize(vacancy.work_mode) === "remote")) continue;

    const keywordText = [vacancy.title, vacancy.description, ...(vacancy.keywords ?? [])].join(" ");
    const keywordHits = containsAny(keywordText, keywords);
    if (keywords.length && keywordHits.length === 0) continue;

    if (scope.minimumSalary !== undefined) {
      if (vacancy.salary_min === null || !vacancy.salary_currency) continue;
      if (normalize(vacancy.salary_currency) !== normalize(scope.salaryCurrency ?? "")) continue;
      if (Number(vacancy.salary_min) < scope.minimumSalary) continue;
    }

    const reasons: string[] = [];
    let score = 0;
    if (titleHits.length) { score += 40; reasons.push("Matches a preferred job title"); }
    if (keywordHits.length) { score += Math.min(30, keywordHits.length * 10); reasons.push("Matches your skills or keywords"); }
    if (locationHits.length || (remoteRequested && normalize(vacancy.work_mode) === "remote")) {
      score += 20; reasons.push("Matches your preferred location");
    }
    if (workModes.includes(normalize(vacancy.work_mode))) { score += 5; reasons.push("Matches your work-mode preference"); }
    if (employmentTypes.includes(normalize(vacancy.employment_type))) { score += 5; reasons.push("Matches your employment preference"); }
    if (scope.minimumSalary !== undefined) reasons.push("Meets your minimum salary filter");

    matches.push({ vacancy, score: Math.min(score, 100), reasons });
  }
  return matches.sort((a, b) => b.score - a.score || a.vacancy.title.localeCompare(b.vacancy.title));
}
