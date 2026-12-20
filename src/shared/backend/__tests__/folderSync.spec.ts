/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any */
import gql from "graphql-tag";
import { MockedFunction } from "vitest";
import { createExecutor } from "test-utils/backend";
import getOriginPrivateDirectory from "native-file-system-adapter/src/getOriginPrivateDirectory";
import nodeAdapter from "native-file-system-adapter/src/adapters/node";
import tmp from "tmp-promise";
import fs from "fs/promises";
import path from "path";
import type { FolderSyncJob } from "shared/backend/services/folderSync";

const requestWritableDirectory = vitest.fn() as MockedFunction<
  typeof window.showDirectoryPicker
>;

const backend = createExecutor({
  fileSystem: {
    requestWritableDirectory,
  },
});

const writeFiles = async (
  root: string,
  files: Record<string, string>
): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(async ([filePath, content]) => {
      const fullPath = path.join(root, filePath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content);
    })
  );
};

const exists = (filePath: string): Promise<boolean> =>
  fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);

const pickSdcard = async (dir: string): Promise<string> => {
  requestWritableDirectory.mockResolvedValueOnce(
    await getOriginPrivateDirectory(nodeAdapter, dir)
  );
  const { data } = await backend.mutate({
    mutation: gql`
      mutation {
        pickSdcardDirectory {
          id
        }
      }
    `,
  });
  return (data?.pickSdcardDirectory as any).id as string;
};

const pickFolder = async (dir: string): Promise<string> => {
  requestWritableDirectory.mockResolvedValueOnce(
    await getOriginPrivateDirectory(nodeAdapter, dir)
  );
  const { data, errors } = await backend.mutate({
    mutation: gql`
      mutation {
        pickLocalFolder {
          id
          name
        }
      }
    `,
  });
  expect(errors).toBeFalsy();
  expect(requestWritableDirectory).toHaveBeenLastCalledWith({
    id: "edgetx-compare-folder",
  });
  return (data?.pickLocalFolder as any).id as string;
};

const JOB_FIELDS = `
  id
  kind
  status
  stage
  processed
  total
  error
  folderLooksLikeBackup
  filesWritten
  filesDeleted
  errors
  entries {
    path
    status
    size
  }
`;

const waitForJob = async (id: string): Promise<FolderSyncJob> => {
  for (let i = 0; i < 200; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { data, errors } = await backend.query({
      query: gql`
        query ($id: ID!) {
          folderSyncJob(id: $id) {
            ${JOB_FIELDS}
          }
        }
      `,
      variables: { id },
    });
    expect(errors).toBeFalsy();
    const job = data?.folderSyncJob as FolderSyncJob;
    if (job.status !== "running") {
      return job;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("Job did not finish");
};

const compare = async (
  sdcardId: string,
  folderId: string
): Promise<FolderSyncJob> => {
  const { data, errors } = await backend.mutate({
    mutation: gql`
      mutation ($sdcardDirectoryId: ID!, $folderId: ID!) {
        startFolderCompare(
          sdcardDirectoryId: $sdcardDirectoryId
          folderId: $folderId
        ) {
          id
        }
      }
    `,
    variables: { sdcardDirectoryId: sdcardId, folderId },
  });
  expect(errors).toBeFalsy();
  return waitForJob((data?.startFolderCompare as any).id as string);
};

const apply = async (
  compareJobId: string,
  paths: string[]
): Promise<FolderSyncJob> => {
  const { data, errors } = await backend.mutate({
    mutation: gql`
      mutation ($compareJobId: ID!, $paths: [String!]!) {
        applyFolderChanges(compareJobId: $compareJobId, paths: $paths) {
          id
        }
      }
    `,
    variables: { compareJobId, paths },
  });
  expect(errors).toBeFalsy();
  return waitForJob((data?.applyFolderChanges as any).id as string);
};

describe("Folder sync", () => {
  let sdDir: tmp.DirectoryResult;
  let folderDir: tmp.DirectoryResult;

  beforeEach(async () => {
    sdDir = await tmp.dir({ unsafeCleanup: true });
    folderDir = await tmp.dir({ unsafeCleanup: true });
  });

  afterEach(async () => {
    await sdDir.cleanup();
    await folderDir.cleanup();
  });

  const setupExample = async (): Promise<void> => {
    await writeFiles(sdDir.path, {
      "MODELS/model01.yml": "name: same",
      "MODELS/model02.yml": "name: changed on radio",
      "MODELS/model03.yml": "name: new on radio",
      "RADIO/radio.yml": "radio: 1",
      "SOUNDS/en/hello.wav": "\u0000binary",
      ".Trashes/junk": "ignored",
      "System Volume Information/IndexerVolumeGuid": "ignored",
    });
    await writeFiles(folderDir.path, {
      "MODELS/model01.yml": "name: same",
      "MODELS/model02.yml": "name: old",
      "MODELS/model09.yml": "name: deleted from radio",
      "RADIO/radio.yml": "radio: 1",
      "SCRIPTS/OLD/old.lua": "-- deleted from radio",
      ".git/HEAD": "ref: refs/heads/main",
      ".gitignore": "*.bak",
    });
  };

  it("lists added, modified and deleted files, skipping hidden entries", async () => {
    await setupExample();
    const job = await compare(
      await pickSdcard(sdDir.path),
      await pickFolder(folderDir.path)
    );

    expect(job).toMatchObject({
      kind: "compare",
      status: "completed",
      stage: "done",
      error: null,
      folderLooksLikeBackup: true,
      processed: 3,
      total: 3,
    });
    expect(job.entries).toEqual([
      { path: "MODELS/model02.yml", status: "modified", size: 22 },
      { path: "MODELS/model03.yml", status: "added", size: 18 },
      { path: "MODELS/model09.yml", status: "deleted", size: 24 },
      { path: "SCRIPTS/OLD/old.lua", status: "deleted", size: 21 },
      { path: "SOUNDS/en/hello.wav", status: "added", size: 7 },
    ]);
  });

  it("applies only the chosen changes and leaves the SD card untouched", async () => {
    await setupExample();
    const compareJob = await compare(
      await pickSdcard(sdDir.path),
      await pickFolder(folderDir.path)
    );

    const applyJob = await apply(compareJob.id, [
      "MODELS/model02.yml",
      "SOUNDS/en/hello.wav",
      "SCRIPTS/OLD/old.lua",
      "not/in/comparison.txt",
    ]);

    expect(applyJob).toMatchObject({
      kind: "apply",
      status: "completed",
      filesWritten: 2,
      filesDeleted: 1,
      errors: [],
      processed: 3,
      total: 3,
    });

    const folder = (p: string): string => path.join(folderDir.path, p);
    await expect(
      fs.readFile(folder("MODELS/model02.yml"), "utf-8")
    ).resolves.toBe("name: changed on radio");
    await expect(
      fs.readFile(folder("SOUNDS/en/hello.wav"), "utf-8")
    ).resolves.toBe("\u0000binary");
    // Deleted file and the folders it left empty are gone
    expect(await exists(folder("SCRIPTS"))).toBe(false);
    // Unchosen changes are not applied
    expect(await exists(folder("MODELS/model03.yml"))).toBe(false);
    expect(await exists(folder("MODELS/model09.yml"))).toBe(true);
    // Hidden entries are never touched
    expect(await exists(folder(".git/HEAD"))).toBe(true);
    expect(await exists(folder(".gitignore"))).toBe(true);
    // SD card is read only
    await expect(
      fs.readFile(path.join(sdDir.path, "MODELS/model02.yml"), "utf-8")
    ).resolves.toBe("name: changed on radio");
  });

  it("shows no differences after applying everything", async () => {
    await setupExample();
    const sdcardId = await pickSdcard(sdDir.path);
    const folderId = await pickFolder(folderDir.path);
    const first = await compare(sdcardId, folderId);
    await apply(
      first.id,
      (first.entries as { path: string }[]).map((e) => e.path)
    );

    const second = await compare(sdcardId, folderId);
    expect(second.entries).toEqual([]);
  });

  it("returns text contents of both sides for a diff", async () => {
    await setupExample();
    const job = await compare(
      await pickSdcard(sdDir.path),
      await pickFolder(folderDir.path)
    );

    const contents = async (filePath: string): Promise<any> => {
      const { data, errors } = await backend.query({
        query: gql`
          query ($compareJobId: ID!, $path: String!) {
            folderSyncFileContents(compareJobId: $compareJobId, path: $path) {
              sdcardContent
              folderContent
            }
          }
        `,
        variables: { compareJobId: job.id, path: filePath },
      });
      expect(errors).toBeFalsy();
      return data?.folderSyncFileContents;
    };

    expect(await contents("MODELS/model02.yml")).toEqual({
      sdcardContent: "name: changed on radio",
      folderContent: "name: old",
    });
    // Binary files have no text content
    expect(await contents("SOUNDS/en/hello.wav")).toEqual({
      sdcardContent: null,
      folderContent: null,
    });
  });

  it("flags a non-empty folder that does not look like an SD card copy", async () => {
    await writeFiles(sdDir.path, { "MODELS/model01.yml": "a" });
    await writeFiles(folderDir.path, { "Documents/letter.txt": "hello" });

    const job = await compare(
      await pickSdcard(sdDir.path),
      await pickFolder(folderDir.path)
    );

    expect(job.folderLooksLikeBackup).toBe(false);
  });

  it("treats an empty folder as a valid target", async () => {
    await writeFiles(sdDir.path, { "MODELS/model01.yml": "a" });

    const job = await compare(
      await pickSdcard(sdDir.path),
      await pickFolder(folderDir.path)
    );

    expect(job.folderLooksLikeBackup).toBe(true);
    expect(job.entries).toEqual([
      { path: "MODELS/model01.yml", status: "added", size: 1 },
    ]);
  });

  it("refuses a folder inside the SD card", async () => {
    await writeFiles(sdDir.path, { "MODELS/model01.yml": "a" });
    await fs.mkdir(path.join(sdDir.path, "BACKUP"));

    const sdcardId = await pickSdcard(sdDir.path);
    // Pick the folder through the SD card's own handle so it is a descendant
    const sdHandle = await getOriginPrivateDirectory(nodeAdapter, sdDir.path);
    requestWritableDirectory.mockResolvedValueOnce(
      await sdHandle.getDirectoryHandle("BACKUP")
    );
    const { data } = await backend.mutate({
      mutation: gql`
        mutation {
          pickLocalFolder {
            id
          }
        }
      `,
    });

    const job = await compare(
      sdcardId,
      (data?.pickLocalFolder as any).id as string
    );
    expect(job.status).toBe("failed");
    expect(job.error).toContain("must not be the SD card");
  });

  it("rejects applying an unknown comparison", async () => {
    const { errors } = await backend.mutate({
      mutation: gql`
        mutation {
          applyFolderChanges(compareJobId: "nope", paths: []) {
            id
          }
        }
      `,
    });
    expect(errors?.[0]?.message).toContain("Comparison not found");
  });
});
