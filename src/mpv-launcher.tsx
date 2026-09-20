import {
  Grid,
  ActionPanel,
  Action,
  showToast,
  Toast,
  getPreferenceValues,
  LocalStorage,
  closeMainWindow,
  Icon,
  confirmAlert,
  Alert,
  environment,
} from "@vicinae/api";
import { useEffect, useState, useMemo, useCallback, ReactNode } from "react";
import { readdir, rm, mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { spawn } from "child_process";
import { existsSync, chmodSync } from "fs";
import { createHash } from "crypto";
import { gunzipSync } from "zlib";

interface Settings {
  animeDirectory: string;
  filmsDirectory: string;
  seriesDirectory: string;
  animeArguments: string;
  filmsArguments: string;
  seriesArguments: string;
}

interface TitleFolder {
  name: string;
  path: string;
  type: "anime" | "series" | "film";
  seriesCount: number;
  firstFile: string | null;
}

interface ThumbnailsCacheEntry {
  thumbnailPath: string;
  fileHash: string;
}

const pluralRules = new Intl.PluralRules("ru");
const LAST_PLAYED_KEY = "last_played_media_v4";
const THUMBNAILS_CACHE_KEY = "thumbnails_cache_v1";
const thumbnailCachePath = join(environment.supportPath, "thumbnails");
const ffmpegPath = join(
  environment.supportPath,
  "bin",
  process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
);
const THUMBNAIL_WORKERS = 3;

const typeDisplayNames: Record<TitleFolder["type"], string> = {
  anime: "Аниме",
  series: "Сериалы",
  film: "Фильмы",
};

const typeIcons: Record<TitleFolder["type"], string> = {
  anime: "🎌",
  series: "📺",
  film: "🎬",
};

function formatSeriesCount(count: number): string {
  const forms: Record<string, string> = {
    one: "серия",
    few: "серии",
    many: "серий",
    other: "серий",
  };
  return `${count} ${forms[pluralRules.select(count)]}`;
}

function launchMpv(videoFile: string, args: string[]) {
  spawn("mpv", [videoFile, ...args], { detached: true, stdio: "ignore" }).unref();
}

async function saveThumbnailsCache(data: Record<string, ThumbnailsCacheEntry>) {
  await LocalStorage.setItem(
    THUMBNAILS_CACHE_KEY,
    JSON.stringify({ thumbnails: data, lastUpdated: Date.now() }),
  );
}

async function getTitleInfo(path: string) {
  try {
    const files = await readdir(path);
    const re = /\.(mp4|mkv|avi|webm|mov|m4v|flv)$/i;
    let first: string | null = null;
    let count = 0;
    for (const f of files) {
      if (!re.test(f)) continue;
      count++;
      if (!first || f.localeCompare(first, undefined, { numeric: true }) < 0) first = f;
    }
    return { file: first ? join(path, first) : null, count };
  } catch {
    return { file: null, count: 0 };
  }
}

function GridItem({
  title,
  thumbnail,
  actions,
}: {
  title: TitleFolder;
  thumbnail: ThumbnailsCacheEntry | undefined;
  actions: ReactNode;
}) {
  const content = thumbnail?.thumbnailPath
    ? `file://${thumbnail.thumbnailPath}`
    : typeIcons[title.type];

  return (
    <Grid.Item
      title={title.name}
      subtitle={title.type !== "film" ? formatSeriesCount(title.seriesCount) : undefined}
      content={content}
      actions={actions}
    />
  );
}

export default function Command() {
  const {
    animeDirectory,
    filmsDirectory,
    seriesDirectory,
    animeArguments,
    filmsArguments,
    seriesArguments,
  } = getPreferenceValues<Settings>();

  const [titles, setTitles] = useState<TitleFolder[]>([]);
  const [lastPlayed, setLastPlayed] = useState<TitleFolder[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<string, ThumbnailsCacheEntry>>({});
  const [searchText, setSearchText] = useState("");
  const [isLoading, setIsLoading] = useState(true);

  const filteredTitles = useMemo(() => {
    const filtered = searchText
      ? titles.filter((t) => t.name.toLowerCase().includes(searchText.toLowerCase()))
      : titles;
    return filtered.reduce(
      (acc, title) => {
        if (!acc[title.type]) acc[title.type] = [];
        acc[title.type].push(title);
        return acc;
      },
      {} as Record<string, TitleFolder[]>,
    );
  }, [titles, searchText]);

  const sortedLastPlayed = useMemo(() => {
    const titlePaths = new Set(titles.map((t) => t.path));
    return lastPlayed.filter((item) => titlePaths.has(item.path));
  }, [titles, lastPlayed]);

  useEffect(() => {
    (async () => {
      await mkdir(thumbnailCachePath, { recursive: true });

      const [lastPlayedJson, thumbnailsJson] = await Promise.all([
        LocalStorage.getItem<string>(LAST_PLAYED_KEY),
        LocalStorage.getItem<string>(THUMBNAILS_CACHE_KEY),
      ]);

      if (lastPlayedJson) setLastPlayed(JSON.parse(lastPlayedJson));

      if (thumbnailsJson) {
        const cache = JSON.parse(thumbnailsJson);
        const validThumbnails: Record<string, ThumbnailsCacheEntry> = {};
        for (const [path, entry] of Object.entries(cache.thumbnails)) {
          const normalized =
            typeof entry === "string"
              ? { thumbnailPath: entry as string, fileHash: "" }
              : (entry as ThumbnailsCacheEntry);
          if (existsSync(normalized.thumbnailPath)) validThumbnails[path] = normalized;
        }
        setThumbnails(validThumbnails);
      }

      setTitles(await loadTitles());
      setIsLoading(false);
    })();
  }, []);

  async function loadTitles(): Promise<TitleFolder[]> {
    const directories = [
      { path: animeDirectory, type: "anime" as const },
      { path: seriesDirectory, type: "series" as const },
      { path: filmsDirectory, type: "film" as const },
    ];
    const results = await Promise.all(
      directories.map(async ({ path, type }) => {
        try {
          const items = await readdir(path, { withFileTypes: true });
          return await Promise.all(
            items
              .filter((item) => item.isDirectory())
              .map(async (dir) => {
                const titlePath = join(path, dir.name);
                const { file, count } = await getTitleInfo(titlePath);
                return { name: dir.name, path: titlePath, type, seriesCount: count, firstFile: file };
              }),
          );
        } catch {
          showToast({
            style: Toast.Style.Failure,
            title: `Error loading ${type} titles`,
            message: `Make sure the directory "${path}" exists`,
          });
          return [];
        }
      }),
    );
    return results.flat().sort((a, b) => a.name.localeCompare(b.name, "ru", { numeric: true }));
  }

  async function saveLastPlayed(title: TitleFolder) {
    const updated = [title, ...lastPlayed.filter((item) => item.path !== title.path)].slice(0, 5);
    await LocalStorage.setItem(LAST_PLAYED_KEY, JSON.stringify(updated));
    setLastPlayed(updated);
  }

  useEffect(() => {
    if (!titles.length) return;
    let cancelled = false;
    const currentThumbnails = { ...thumbnails };
    const queue = [...titles];

    async function processTitle(title: TitleFolder) {
      const { firstFile, path } = title;
      if (!firstFile) {
        if (currentThumbnails[path]) {
          delete currentThumbnails[path];
          if (!cancelled) {
            setThumbnails({ ...currentThumbnails });
            saveThumbnailsCache(currentThumbnails);
          }
        }
        return;
      }

      const fileHash = createHash("md5").update(firstFile).digest("hex");
      const cached = currentThumbnails[path];
      if (cached?.fileHash === fileHash && existsSync(cached.thumbnailPath)) return;
      if (cached?.thumbnailPath && existsSync(cached.thumbnailPath)) {
        await rm(cached.thumbnailPath).catch(console.error);
      }

      const thumbnailPath = join(thumbnailCachePath, `${fileHash}.jpg`);
      try {
        if (!existsSync(thumbnailPath)) await generateThumbnail(firstFile, thumbnailPath);
        currentThumbnails[path] = { thumbnailPath, fileHash };
        if (!cancelled) {
          setThumbnails({ ...currentThumbnails });
          saveThumbnailsCache(currentThumbnails);
        }
      } catch (error) {
        console.error(`Thumbnail generation failed for ${path}:`, error);
      }
    }

    async function worker() {
      while (!cancelled && queue.length) {
        const title = queue.shift();
        if (title) await processTitle(title);
      }
    }

    Promise.all(Array.from({ length: THUMBNAIL_WORKERS }, worker));

    return () => {
      cancelled = true;
    };
  }, [titles]);

  async function play(title: TitleFolder) {
    try {
      if (!title.firstFile) throw new Error("No video found");
      const argsMap = { anime: animeArguments, series: seriesArguments, film: filmsArguments };
      const args = (argsMap[title.type] || "").split(" ").filter(Boolean);
      launchMpv(title.firstFile, args);
      closeMainWindow();
      saveLastPlayed(title);
    } catch (error) {
      showToast({
        style: Toast.Style.Failure,
        title: "Error",
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  async function deleteTitleFolder(title: TitleFolder) {
    if (
      !(await confirmAlert({
        title: `Delete "${title.name}"?`,
        message: "This action is permanent and cannot be undone.",
        icon: Icon.Trash,
        primaryAction: { title: "Delete", style: Alert.ActionStyle.Destructive },
      }))
    )
      return;

    try {
      await rm(title.path, { recursive: true, force: true });
      showToast({ style: Toast.Style.Success, title: "Folder Deleted", message: `Removed "${title.name}"` });

      const updatedLastPlayed = lastPlayed.filter((item) => item.path !== title.path);
      setTitles((prev) => prev.filter((t) => t.path !== title.path));
      setLastPlayed(updatedLastPlayed);
      await LocalStorage.setItem(LAST_PLAYED_KEY, JSON.stringify(updatedLastPlayed));

      const cached = thumbnails[title.path];
      if (cached?.thumbnailPath && existsSync(cached.thumbnailPath)) {
        await rm(cached.thumbnailPath).catch(console.error);
      }
      const updatedThumbnails = { ...thumbnails };
      delete updatedThumbnails[title.path];
      setThumbnails(updatedThumbnails);
      saveThumbnailsCache(updatedThumbnails);
    } catch (error) {
      showToast({
        style: Toast.Style.Failure,
        title: "Deletion Failed",
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  const titleActions = useCallback(
    (title: TitleFolder, isLastPlayed = false) => (
      <ActionPanel>
        <ActionPanel.Section>
          <Action
            title={isLastPlayed ? "Продолжить просмотр" : "Начать просмотр"}
            onAction={() => play(title)}
            icon={Icon.Play}
          />
          <Action
            title="Открыть директорию"
            icon={Icon.Folder}
            shortcut={{ modifiers: ["ctrl"], key: "enter" }}
            onAction={() => spawn("nautilus", [title.path], { detached: true, stdio: "ignore" }).unref()}
          />
        </ActionPanel.Section>
        <ActionPanel.Section>
          <Action
            title="Удалить директорию"
            icon={Icon.Trash}
            style={Action.Style.Destructive}
            onAction={() => deleteTitleFolder(title)}
            shortcut={{ modifiers: ["ctrl"], key: "d" }}
          />
        </ActionPanel.Section>
      </ActionPanel>
    ),
    [titles, lastPlayed],
  );

  return (
    <Grid
      fit={Grid.Fit.Fill}
      aspectRatio="4/3"
      isLoading={isLoading}
      searchBarPlaceholder="Поиск..."
      columns={5}
      onSearchTextChange={setSearchText}
      searchText={searchText}
      navigationTitle="MPV Launcher"
    >
      {sortedLastPlayed.length > 0 && !searchText && (
        <Grid.Section title="Продолжить просмотр">
          {sortedLastPlayed.map((item) => {
            const actual = titles.find((t) => t.path === item.path);
            if (!actual) return null;
            return (
              <GridItem
                key={item.path}
                title={actual}
                thumbnail={thumbnails[actual.path]}
                actions={titleActions(actual, true)}
              />
            );
          })}
        </Grid.Section>
      )}
      {(["anime", "series", "film"] as const).map((type) => {
        const typeTitles = filteredTitles[type] || [];
        if (typeTitles.length === 0) return null;
        return (
          <Grid.Section key={type} title={typeDisplayNames[type]}>
            {typeTitles.map((title) => (
              <GridItem
                key={title.path}
                title={title}
                thumbnail={thumbnails[title.path]}
                actions={titleActions(title)}
              />
            ))}
          </Grid.Section>
        );
      })}
    </Grid>
  );
}

function getFFmpegAssetName(): string {
  const platformMap: Record<string, string> = { win32: "win32", linux: "linux", darwin: "darwin" };
  const archMap: Record<string, string> = { x64: "x64", ia32: "ia32", arm64: "arm64", arm: "arm" };
  const platform = platformMap[process.platform];
  const arch = archMap[process.arch];
  if (!platform || !arch) throw new Error(`Неподдерживаемая платформа: ${process.platform}/${process.arch}`);
  return `ffmpeg-${platform}-${arch}`;
}

async function getFFmpeg(): Promise<string> {
  try {
    await new Promise((resolve, reject) => {
      spawn("ffmpeg", ["-version"], { stdio: "ignore" })
        .on("close", (code) => (code === 0 ? resolve(null) : reject()))
        .on("error", reject);
    });
    return "ffmpeg";
  } catch {
    if (existsSync(ffmpegPath)) return ffmpegPath;
    await mkdir(join(environment.supportPath, "bin"), { recursive: true });
    await showToast({ style: Toast.Style.Animated, title: "Загрузка ffmpeg..." });
    const assetName = getFFmpegAssetName();
    const response = await fetch(
      `https://github.com/eugeneware/ffmpeg-static/releases/latest/download/${assetName}.gz`,
    );
    if (!response.ok) throw new Error("Не удалось скачать");
    const compressed = new Uint8Array(await response.arrayBuffer());
    await writeFile(ffmpegPath, gunzipSync(compressed));
    if (process.platform !== "win32") chmodSync(ffmpegPath, 0o755);
    await showToast({ style: Toast.Style.Success, title: "ffmpeg загружен" });
    return ffmpegPath;
  }
}

async function generateThumbnail(videoFile: string, thumbnailPath: string) {
  const ffmpeg = spawn(await getFFmpeg(), [
    "-ss", "00:05:00",
    "-i", videoFile,
    "-vframes", "1",
    "-f", "image2",
    "-y",
    "-loglevel", "quiet",
    "-preset", "ultrafast",
    thumbnailPath,
  ]);

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      ffmpeg.kill();
      reject(new Error("FFmpeg timeout"));
    }, 10000);

    ffmpeg.on("close", (code) => {
      clearTimeout(timeout);
      code === 0 && existsSync(thumbnailPath)
        ? resolve()
        : reject(new Error(`FFmpeg failed with code ${code}`));
    });
    ffmpeg.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

