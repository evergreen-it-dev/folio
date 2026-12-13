import { describe, expect, it } from 'vitest';
import { newPageOpenState, parsePageOpenState } from './newPage';

describe('newPageOpenState', () => {
  it('opens a new document in Source, ready to type its title', () => {
    expect(newPageOpenState('doc')).toEqual({ startEditing: true, mode: 'source' });
  });

  it('says nothing for the other kinds, which bring their own surface', () => {
    expect(newPageOpenState('board')).toBeUndefined();
    expect(newPageOpenState('table')).toBeUndefined();
    expect(newPageOpenState('pdf')).toBeUndefined();
  });
});

describe('parsePageOpenState', () => {
  it('keeps a valid request', () => {
    expect(parsePageOpenState({ startEditing: true, mode: 'source' })).toEqual({ startEditing: true, mode: 'source' });
    expect(parsePageOpenState({ startEditing: true })).toEqual({ startEditing: true });
    expect(parsePageOpenState({ mode: 'live' })).toEqual({ mode: 'live' });
  });

  it('drops a mode the editor does not have and state written by hand', () => {
    expect(parsePageOpenState({ startEditing: true, mode: 'wysiwyg' })).toEqual({ startEditing: true });
    expect(parsePageOpenState({ mode: 'edit' })).toBeNull();
    expect(parsePageOpenState(null)).toBeNull();
    expect(parsePageOpenState('startEditing')).toBeNull();
    expect(parsePageOpenState({ startEditing: 'yes' })).toBeNull();
  });
});
