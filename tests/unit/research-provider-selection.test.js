import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectDefaultResearchSourceProvider } from '../../src/index.js';
import { TavilySearchProvider } from '../../src/providers/research/TavilySearchProvider.js';
import { GoogleNewsRssSearchProvider } from '../../src/providers/research/GoogleNewsRssSearchProvider.js';
import { DuckDuckGoSearchProvider } from '../../src/providers/research/DuckDuckGoSearchProvider.js';
import { GdeltSearchProvider } from '../../src/providers/research/GdeltSearchProvider.js';
import { FallbackResearchSourceProvider } from '../../src/providers/research/FallbackResearchSourceProvider.js';

function withTavilyKey(value, fn) {
  const previous = process.env.TAVILY_API_KEY;
  if (value === undefined) delete process.env.TAVILY_API_KEY;
  else process.env.TAVILY_API_KEY = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
  }
}

test('selects a FallbackResearchSourceProvider wrapping GoogleNewsRssSearchProvider (resolution on) + GDELT when TAVILY_API_KEY is not configured', () => {
  withTavilyKey(undefined, () => {
    const provider = selectDefaultResearchSourceProvider();
    assert.ok(provider instanceof FallbackResearchSourceProvider);
    assert.ok(provider._primary instanceof GoogleNewsRssSearchProvider);
    assert.equal(provider._primary._resolveWrapperUrls, true);
    assert.ok(provider._fallback instanceof GdeltSearchProvider);
    assert.equal(provider._stampProviderId, true);
  });
});

test('selects a FallbackResearchSourceProvider wrapping Tavily+DuckDuckGo when TAVILY_API_KEY is configured', () => {
  withTavilyKey('tvly-test-key', () => {
    const provider = selectDefaultResearchSourceProvider();
    assert.ok(provider instanceof FallbackResearchSourceProvider);
    assert.ok(provider._primary instanceof TavilySearchProvider);
    assert.ok(provider._fallback instanceof DuckDuckGoSearchProvider);
  });
});

test('does not select a bare TavilySearchProvider when TAVILY_API_KEY is configured (fallback wrapper is used instead)', () => {
  withTavilyKey('tvly-test-key', () => {
    const provider = selectDefaultResearchSourceProvider();
    assert.ok(!(provider instanceof TavilySearchProvider));
  });
});