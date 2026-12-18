import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PlaylistPanel } from '../src/components/PlaylistPanel';
import type { PlaylistInfo } from '../shared/types';

const playlist: PlaylistInfo = {
  id: 'UCnation',
  title: 'NationCre8tive',
  creator: 'NationCre8tive',
  platform: 'youtube',
  kind: 'channel',
  videoCount: 4,
  totalDurationSeconds: 3600,
  estimatedBytes: 0,
  sourceUrl: 'https://www.youtube.com/@NationCre8tive',
  fetchedAt: new Date().toISOString(),
  videos: [
    { id: 'full1', title: 'Full Clip One', durationSeconds: 600, url: 'https://www.youtube.com/watch?v=full1', index: 1, isAvailable: true, section: 'uploads' },
    { id: 'full2', title: 'Full Clip Two', durationSeconds: 700, url: 'https://www.youtube.com/watch?v=full2', index: 2, isAvailable: true, section: 'uploads' },
    { id: 'short1', title: 'Quick Tip', durationSeconds: 45, url: 'https://www.youtube.com/watch?v=short1', index: 3, isAvailable: true, section: 'shorts', playlistTitle: 'Shorts' },
    { id: 'course1', title: 'Lesson 1', durationSeconds: 900, url: 'https://www.youtube.com/watch?v=course1', index: 4, isAvailable: true, section: 'course', playlistTitle: 'Design Basics' },
  ],
};

describe('PlaylistPanel channel section selection', () => {
  it('section chips select/clear exactly that section’s available videos', () => {
    const onSelectMany = vi.fn();
    render(
      <PlaylistPanel
        playlist={playlist}
        selected={new Set(['full1', 'full2', 'short1'])}
        onToggle={() => undefined}
        onSelectAll={() => undefined}
        onSelectNone={() => undefined}
        onSelectMany={onSelectMany}
        estimatedBytes={0}
      />
    );

    // Shorts are fully selected → chip offers to clear just the shorts.
    fireEvent.click(screen.getByRole('button', { name: /clear shorts videos/i }));
    expect(onSelectMany).toHaveBeenCalledWith(['short1'], false);

    // Courses are untouched → chip selects the whole course section.
    onSelectMany.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /select all courses videos/i }));
    expect(onSelectMany).toHaveBeenCalledWith(['course1'], true);

    expect(screen.getByText('Full videos')).toBeTruthy();
    expect(screen.getByText('2/2')).toBeTruthy();
  });

  it('group headers toggle one playlist/course group at a time', () => {
    const onSelectMany = vi.fn();
    render(
      <PlaylistPanel
        playlist={playlist}
        selected={new Set(['full1'])}
        onToggle={() => undefined}
        onSelectAll={() => undefined}
        onSelectNone={() => undefined}
        onSelectMany={onSelectMany}
        estimatedBytes={0}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /select all videos in design basics/i }));
    expect(onSelectMany).toHaveBeenCalledWith(['course1'], true);
  });

  it('renders section chips even without a server summary (derived from tags)', () => {
    render(
      <PlaylistPanel
        playlist={playlist}
        selected={new Set()}
        onToggle={() => undefined}
        onSelectAll={() => undefined}
        onSelectNone={() => undefined}
        onSelectMany={() => undefined}
        estimatedBytes={0}
      />
    );
    expect(screen.getByRole('button', { name: /select all full videos/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /select all live streams/i })).toBeNull();
  });
});
