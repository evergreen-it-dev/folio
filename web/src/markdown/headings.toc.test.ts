import { describe, it, expect } from 'vitest';
import { extractHeadings, outlineDepths } from './headings';

const SRC = `# 2026 Year Review

# Info for analysis

# **Global questions for Review discussion**

> **«How far have we come …»**

## **1. Market Leadership** Defending the position

text

## **2. Growth Engine** Scaling up

# Evidence collection - what to prepare

## 1. Retention & Expansion Review

### 1.1. Key indicators

### 7.1. Churn

# 2. New Business Review

### 2.1. Deal register
`;

describe('outline', () => {
  it('keeps the author numbers and strips inline markup', () => {
    expect(extractHeadings(SRC).map((h) => h.text)).toEqual([
      '2026 Year Review', 'Info for analysis', 'Global questions for Review discussion',
      '1. Market Leadership Defending the position', '2. Growth Engine Scaling up',
      'Evidence collection - what to prepare', '1. Retention & Expansion Review',
      '1.1. Key indicators', '7.1. Churn', '2. New Business Review', '2.1. Deal register',
    ]);
  });
  it('indents by real level relative to the shallowest', () => {
    expect(outlineDepths(extractHeadings(SRC))).toEqual([0, 0, 0, 1, 1, 0, 1, 2, 2, 0, 2]);
  });
  it('is flush when the page starts at h2', () => {
    expect(outlineDepths([{ level: 2 }, { level: 3 }, { level: 2 }])).toEqual([0, 1, 0]);
    expect(outlineDepths([])).toEqual([]);
  });
});
