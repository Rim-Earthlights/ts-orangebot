import { YTNodes } from 'youtubei.js';
import { getInnertube } from './innertube.js';

// 非公開・削除済みの動画はプレイリスト上でこのタイトルになる
const UNAVAILABLE_TITLES = ['[Private video]', '[Deleted video]', 'Private video', 'Deleted video'];

/**
 * プレイリストの動画を抽出する
 * @param playlistId
 * @returns
 */
export async function getPlaylistItems(playlistId: string): Promise<{ title: string; playlists: YoutubePlaylists[] }> {
  const innertube = await getInnertube();
  let playlist = await innertube.getPlaylist(playlistId);
  const title = playlist.info.title ?? '';

  const result: YoutubePlaylists[] = [];
  for (;;) {
    for (const item of playlist.items) {
      const video = toPlaylistItem(item);
      if (video) {
        result.push(video);
      }
    }
    if (!playlist.has_continuation) {
      break;
    }
    playlist = await playlist.getContinuation();
  }

  return { title, playlists: result };
}

/**
 * プレイリストの項目を動画情報に変換する。動画でない項目や再生できない動画は undefined を返す
 * (YouTube 側の形式が LockupView に移行中のため、旧形式の PlaylistVideo にも対応する)
 */
function toPlaylistItem(item: YTNodes.PlaylistVideo | YTNodes.LockupView | YTNodes.ReelItem | YTNodes.ShortsLockupView): YoutubePlaylists | undefined {
  let videoId: string | undefined;
  let title: string | undefined;

  if (item.is(YTNodes.PlaylistVideo)) {
    if (!item.is_playable) {
      return undefined;
    }
    videoId = item.id;
    title = item.title.toString();
  } else if (item.is(YTNodes.LockupView) && item.content_type === 'VIDEO') {
    videoId = item.content_id;
    title = item.metadata?.title?.toString();
  }

  if (!videoId || !title || UNAVAILABLE_TITLES.includes(title)) {
    return undefined;
  }

  return {
    videoId,
    title,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
  };
}

/**
 * プレイリストの動画情報
 */
export interface YoutubePlaylists {
  videoId: string;
  title: string;
  thumbnail: string;
}
