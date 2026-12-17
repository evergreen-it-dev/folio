import { describe, expect, it } from 'vitest';
import { newPageOpenState, parsePageOpenState } from './newPage';

describe('newPageOpenState', () => {
  it('opens a new document in Live edit or Source with the title selected', () => {
    expect(newPageOpenState('doc', 'source')).toEqual({ startEditing: true, mode: 'source', selectTitle: true });
    expect(newPageOpenState('doc', 'live')).toEqual({ startEditing: true, mode: 'live', selectTitle: true });
  });

  it('says nothing in Reading, which is how every page opens by default', () => {
    expect(newPageOpenState('doc', 'reading')).toBeUndefined();
    expect(newPageOpenState('doc', undefined)).toBeUndefined();
  });

  it('says nothing for the other kinds, which bring their own surface', () => {
    expect(newPageOpenState('board', 'source')).toBeUndefined();
    expect(newPageOpenState('table', 'live')).toBeUndefined();
    expect(newPageOpenState('pdf', 'source')).toBeUndefined();
  });
});

describe('parsePageOpenState', () => {
  it('keeps a valid request', () => {
    expect(parsePageOpenState({ startEditing: true, mode: 'source', selectTitle: true })).toEqual({ startEditing: true, mode: 'source', selectTitle: true });
    expect(parsePageOpenState({ startEditing: true })).toEqual({ startEditing: true });
    expect(parsePageOpenState({ mode: 'live' })).toEqual({ mode: 'live' });
  });

  it('does not select the title in Reading', () => {
    expect(parsePageOpenState({ mode: 'reading', selectTitle: true })).toEqual({ mode: 'reading' });
    expect(parsePageOpenState({ startEditing: true, selectTitle: true })).toEqual({ startEditing: true });
  });

  it('drops a mode the editor does not have and state written by hand', () => {
    expect(parsePageOpenState({ startEditing: true, mode: 'wysiwyg' })).toEqual({ startEditing: true });
    expect(parsePageOpenState({ mode: 'edit' })).toBeNull();
    expect(parsePageOpenState(null)).toBeNull();
    expect(parsePageOpenState('startEditing')).toBeNull();
    expect(parsePageOpenState({ startEditing: 'yes' })).toBeNull();
  });
});
