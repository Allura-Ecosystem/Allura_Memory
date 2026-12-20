import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const directory = new URL('../migrations/', import.meta.url);
const orderedFiles = [
  '001-authority.sql',
  '002-access.sql',
  '003-capture.sql',
  '004-proposals.sql',
  '005-decisions.sql',
  '006-corrections.sql',
  '007-lifecycle.sql',
  '008-restoration.sql',
  '009-index.sql',
  '010-retrieval.sql',
  '011-federation.sql',
  '012-operations.sql',
  '013-device-authority.sql',
  '014-device-lifecycle.sql',
  '015-projection.sql',
  '016-bumblebee-configuration.sql',
  '017-bumblebee-leases.sql',
  '018-bumblebee-ingestion.sql',
  '019-app-modules.sql',
] as const;

export async function loadMigrations(): Promise<{
  file: string;
  version: number;
  source: string;
  digest: string;
}[]> {
  const files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort();
  // Applying, packing and recovering a schema all require the same closed inventory.
  if (files.length !== orderedFiles.length || orderedFiles.some((file, index) =>
    file !== files[index] || Number(file.slice(0, 3)) !== index + 1
  )) {
    throw new Error('migration file inventory mismatch');
  }

  return Promise.all(orderedFiles.map(async (file, index) => {
    const bytes = await readFile(new URL(file, directory));
    return {
      file,
      version: index + 1,
      source: bytes.toString('utf8'),
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  }));
}
