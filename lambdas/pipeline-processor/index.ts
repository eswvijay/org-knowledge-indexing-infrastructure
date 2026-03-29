interface PipelineProcessorInput {
  pipelineNames: string[];
  packageNames: string[];
}

interface PipelineStructure {
  stages?: Array<{
    stageType: string;
    targets?: Array<{ type: string; name?: string }>;
  }>;
}

const CI_API_ENDPOINT = process.env.CI_API_ENDPOINT ?? "https://api.ci-pipelines.example.com/";

const fetchPipelineStructure = async (pipelineName: string): Promise<PipelineStructure> => {
  const response = await fetch(`${CI_API_ENDPOINT}pipelines/${encodeURIComponent(pipelineName)}/structure`);
  if (!response.ok) throw new Error(`Pipeline API ${response.status} for ${pipelineName}`);
  return response.json() as Promise<PipelineStructure>;
};

const extractPackages = (structure: PipelineStructure): string[] => {
  const packagesStage = structure.stages?.find((s) => s.stageType === "PACKAGES");
  if (!packagesStage?.targets) return [];

  return [
    ...new Set(
      packagesStage.targets
        .filter((t): t is { type: string; name: string } => t.type === "PKG" && !!t.name)
        .map((t) => t.name),
    ),
  ];
};

export const handler = async (event: PipelineProcessorInput): Promise<{ packages: string[] }> => {
  const { pipelineNames = [], packageNames = [] } = event;

  if (!pipelineNames.length && !packageNames.length) {
    throw new Error("At least one pipelineName or packageName required");
  }

  const discovered = new Set<string>();

  const results = await Promise.allSettled(
    pipelineNames.map(async (name) => {
      const structure = await fetchPipelineStructure(name);
      return extractPackages(structure);
    }),
  );

  results.forEach((result) => {
    if (result.status === "fulfilled") {
      result.value.forEach((pkg) => discovered.add(pkg));
    }
  });

  packageNames.forEach((pkg) => discovered.add(pkg));

  return { packages: Array.from(discovered) };
};
