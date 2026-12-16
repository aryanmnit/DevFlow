import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';

/** simulator/data, resolved the same way from src/ (ts-jest) and dist/ (node). */
export const DATA_DIR = path.resolve(__dirname, '..', 'data');

export interface ServiceConfig {
  name: string;
  path_patterns: string[];
  depends_on: string[];
}

export interface RepositoryConfig {
  github_id: number;
  full_name: string;
}

export interface ServicesFile {
  repository: RepositoryConfig;
  services: ServiceConfig[];
}

export interface DependencyEdge {
  from: string;
  to: string;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

export function parseServicesYaml(text: string): ServicesFile {
  const doc = parse(text) as Partial<ServicesFile> | null;
  const repo = doc?.repository;
  if (!repo || typeof repo.github_id !== 'number' || typeof repo.full_name !== 'string') {
    throw new Error('services.yaml: repository.github_id and repository.full_name are required');
  }
  if (!Array.isArray(doc.services) || doc.services.length === 0) {
    throw new Error('services.yaml: services must be a non-empty list');
  }
  const names = new Set<string>();
  for (const s of doc.services) {
    if (typeof s?.name !== 'string' || s.name.length === 0) {
      throw new Error('services.yaml: every service needs a name');
    }
    if (names.has(s.name)) throw new Error(`services.yaml: duplicate service ${s.name}`);
    names.add(s.name);
    if (!isStringArray(s.path_patterns) || !isStringArray(s.depends_on)) {
      throw new Error(`services.yaml: ${s.name} needs path_patterns and depends_on string lists`);
    }
  }
  for (const s of doc.services) {
    for (const dep of s.depends_on) {
      if (!names.has(dep)) throw new Error(`services.yaml: ${s.name} depends on unknown ${dep}`);
    }
  }
  return { repository: repo, services: doc.services };
}

export function parseDependencyMap(text: string): DependencyEdge[] {
  const doc = parse(text) as { edges?: unknown } | null;
  if (!doc || !Array.isArray(doc.edges)) throw new Error('dependency-map.yaml: edges list required');
  return doc.edges.map((e: unknown) => {
    const edge = e as Partial<DependencyEdge>;
    if (typeof edge?.from !== 'string' || typeof edge?.to !== 'string') {
      throw new Error('dependency-map.yaml: each edge needs from and to');
    }
    return { from: edge.from, to: edge.to };
  });
}

export function loadServices(dir = DATA_DIR): ServicesFile {
  return parseServicesYaml(fs.readFileSync(path.join(dir, 'services.yaml'), 'utf8'));
}

export function loadDependencyMap(dir = DATA_DIR): DependencyEdge[] {
  return parseDependencyMap(fs.readFileSync(path.join(dir, 'dependency-map.yaml'), 'utf8'));
}

/** Converts a services.yaml glob (`**`, `*`) into an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Names of services whose path_patterns match `file`. */
export function servicesForFile(file: string, services: ServiceConfig[]): string[] {
  return services
    .filter((s) => s.path_patterns.some((p) => globToRegExp(p).test(file)))
    .map((s) => s.name);
}
