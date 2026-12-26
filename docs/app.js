// ==========================================================================
// Orbital X — Official Showcase Website Client (app.js)
// Apple Design System & Interactive Hardware Advisor
// ==========================================================================

document.addEventListener('DOMContentLoaded', () => {
  initMobileNav();
  initOSDetection();
  initModeSwitcher();
  initCopyButtons();
  initFPSSimulator();
  initHardwareAdvisor();
  initTierFilterTabs();
  initFadeInAnimations();
  initFAQAccordion();
  initReportIssuePage();
  initMockupApprovalDemo();
  initGitHubReleaseSync();
  initDocsSearch();
  initKeyboardShortcutsSheet();
  initFeatureShowcaseTabs();
  initChangelogTimeline();
});


// 0. Mobile Navigation Toggle Drawer
function initMobileNav() {
  const toggleBtn = document.getElementById('mobile-nav-toggle');
  const navLinks = document.querySelector('.nav-links');
  if (!toggleBtn || !navLinks) return;

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = navLinks.classList.toggle('active');
    toggleBtn.classList.toggle('active', isOpen);
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
  });

  document.addEventListener('click', (e) => {
    if (!navLinks.contains(e.target) && !toggleBtn.contains(e.target)) {
      navLinks.classList.remove('active');
      toggleBtn.classList.remove('active');
      toggleBtn.setAttribute('aria-expanded', 'false');
    }
  });

  navLinks.querySelectorAll('a').forEach(link => {
    link.addEventListener('click', () => {
      navLinks.classList.remove('active');
      toggleBtn.classList.remove('active');
      toggleBtn.setAttribute('aria-expanded', 'false');
    });
  });
}

// 1. Detect User OS & update main CTA with verified v2.7.0 release URLs
function initOSDetection() {
  const ua = window.navigator.userAgent.toLowerCase();
  const ctaBtn = document.getElementById('hero-download-btn');
  const ctaLabel = document.getElementById('hero-download-label');

  if (!ctaBtn || !ctaLabel) return;

  if (ua.includes('win')) {
    ctaLabel.textContent = 'Download for Windows (x64)';
    ctaBtn.href = 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_x64-setup.exe';
  } else if (ua.includes('mac')) {
    ctaLabel.textContent = 'Download for macOS (Apple Silicon & Intel)';
    ctaBtn.href = 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_aarch64.dmg';
  } else if (ua.includes('linux')) {
    ctaLabel.textContent = 'Download for Linux (.AppImage)';
    ctaBtn.href = 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_amd64.AppImage';
  } else {
    ctaLabel.textContent = 'Download Orbital X (v2.7.0)';
    ctaBtn.href = 'https://github.com/daxp472/Orbital-X/releases/tag/v2.7.0';
  }
}

// 2. Interactive Operating Mode Switcher Demo
const modeData = {
  dev: {
    title: 'Dev Mode (Default & Balanced)',
    desc: 'Perfect for day-to-day coding. File searches and inspections are completely automatic. Any file edit or terminal command presents an interactive Approval Card with Monaco Diff preview before execution.',
    fileReads: 'Automatic (Zero Prompts)',
    fileWrites: 'Approval Card with Diff Preview',
    terminal: 'Approval Required',
    risk: 'Kernel-Enforced Sandboxing',
    badgeClass: 'active'
  },
  pro: {
    title: 'Agent Pro Mode (Autonomous Prototyping)',
    desc: 'High-autonomy execution inside the workspace boundaries. Reads, edits, symbol maps, and allowlisted test/build commands execute automatically without interruption. Perfect for feature generation and automated refactoring.',
    fileReads: 'Automatic',
    fileWrites: 'Automatic (with undo journal)',
    terminal: 'Safe build/test commands auto-run',
    risk: 'Destructive commands strictly blocked',
    badgeClass: 'pro active'
  },
  user: {
    title: 'User Mode (Explicit Audit Trail)',
    desc: 'Strict per-operation confirmation. Every file read, directory search, file write, and terminal command requires explicit user approval before the agent proceeds. Maximum transparency for sensitive codebases.',
    fileReads: 'Approval Required',
    fileWrites: 'Approval Required',
    terminal: 'Approval Required',
    risk: 'Complete Manual Verification',
    badgeClass: 'user active'
  }
};

function initModeSwitcher() {
  const tabs = document.querySelectorAll('.mode-tab-btn');
  const titleEl = document.getElementById('mode-display-title');
  const descEl = document.getElementById('mode-display-desc');
  const readsEl = document.getElementById('mode-rule-reads');
  const writesEl = document.getElementById('mode-rule-writes');
  const terminalEl = document.getElementById('mode-rule-terminal');
  const safetyEl = document.getElementById('mode-rule-safety');

  if (!tabs.length || !titleEl) return;

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.className = 'mode-tab-btn' + (t.dataset.mode === 'pro' ? ' pro' : t.dataset.mode === 'user' ? ' user' : ''));
      const modeKey = tab.dataset.mode;
      const data = modeData[modeKey];
      if (!data) return;

      tab.className = `mode-tab-btn ${data.badgeClass}`;
      titleEl.textContent = data.title;
      descEl.textContent = data.desc;
      readsEl.textContent = data.fileReads;
      writesEl.textContent = data.fileWrites;
      terminalEl.textContent = data.terminal;
      safetyEl.textContent = data.risk;
    });
  });
}

// 3. One-Click Copy to Clipboard with Tactile Feedback
function initCopyButtons() {
  document.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const textToCopy = btn.getAttribute('data-copy');
      try {
        await navigator.clipboard.writeText(textToCopy);
        const originalText = btn.textContent;
        btn.textContent = 'Copied';
        btn.style.borderColor = 'var(--accent-cyan)';
        btn.style.color = '#ffffff';
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.borderColor = '';
          btn.style.color = '';
        }, 2000);
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    });
  });
}

// 4. Live FPS & Latency Counter
function initFPSSimulator() {
  const fpsEl = document.getElementById('live-fps-val');
  if (!fpsEl) return;

  let lastTime = performance.now();
  let frameCount = 0;

  function countFrames(now) {
    frameCount++;
    if (now - lastTime >= 1000) {
      const actualFps = Math.round((frameCount * 1000) / (now - lastTime));
      fpsEl.textContent = `${Math.min(actualFps, 144)} FPS`;
      frameCount = 0;
      lastTime = now;
    }
    requestAnimationFrame(countFrames);
  }

  requestAnimationFrame(countFrames);
}

// 5. Interactive Hardware Fit Advisor & VRAM Sizer
function initHardwareAdvisor() {
  let selectedVRAM = 8;
  let selectedRAM = 16;

  const vramPills = document.querySelectorAll('#vram-pills .pill-choice');
  const ramPills = document.querySelectorAll('#ram-pills .pill-choice');
  const summaryText = document.getElementById('hw-status-text');
  const modelCards = document.querySelectorAll('.model-card');

  function updateFit() {
    // Update summary text
    let summaryDesc = 'Balanced Developer Rig';
    if (selectedRAM < 16) summaryDesc = 'Insufficient RAM (Upgrade to 16GB Recommended)';
    else if (selectedVRAM >= 16 && selectedRAM >= 32) summaryDesc = 'High-Performance Workstation';
    else if (selectedVRAM >= 12) summaryDesc = 'Excellent GPU Accelerated Machine';

    if (summaryText) {
      summaryText.textContent = `Hardware: ${selectedVRAM} GB VRAM • ${selectedRAM} GB RAM (${summaryDesc})`;
    }

    modelCards.forEach(card => {
      const vramReq = parseFloat(card.dataset.vramReq || '8');
      const ramReq = parseFloat(card.dataset.ramReq || '16');
      const fitBadge = card.querySelector('.fit-badge');
      if (!fitBadge) return;

      // Reset badge classes
      fitBadge.className = 'fit-badge';

      if (selectedRAM < 16) {
        fitBadge.classList.add('fit-heavy');
        fitBadge.textContent = 'Low RAM (Freeze Risk)';
      } else if (selectedVRAM >= vramReq) {
        fitBadge.classList.add('fit-optimal');
        fitBadge.textContent = '100% GPU VRAM';
      } else if (selectedVRAM >= vramReq * 0.45 && selectedRAM >= ramReq) {
        fitBadge.classList.add('fit-hybrid');
        fitBadge.textContent = 'Hybrid CPU/GPU';
      } else {
        fitBadge.classList.add('fit-heavy');
        fitBadge.textContent = 'VRAM Shortage';
      }
    });
  }

  vramPills.forEach(pill => {
    pill.addEventListener('click', () => {
      vramPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedVRAM = parseFloat(pill.dataset.vram || '8');
      updateFit();
    });
  });

  ramPills.forEach(pill => {
    pill.addEventListener('click', () => {
      ramPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedRAM = parseFloat(pill.dataset.ram || '16');
      updateFit();
    });
  });

  updateFit();
}

// 6. Tier Filter Tabs for Model Cards
function initTierFilterTabs() {
  const tabs = document.querySelectorAll('.tier-tab-btn');
  const cards = document.querySelectorAll('.model-card');

  if (!tabs.length || !cards.length) return;

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      const selectedTier = tab.dataset.tier;

      cards.forEach(card => {
        if (selectedTier === 'all' || card.dataset.tier === selectedTier) {
          card.style.display = 'flex';
        } else {
          card.style.display = 'none';
        }
      });
    });
  });
}

// 7. Fade In Animations (Intersection Observer)
function initFadeInAnimations() {
  // Check for Intersection Observer support
  if (!('IntersectionObserver' in window)) {
    // Fallback: show all elements immediately
    document.querySelectorAll('.fade-in, .fade-in-up').forEach(el => {
      el.classList.add('visible');
    });
    return;
  }

  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('visible');
        // Stop observing once visible
        observer.unobserve(entry.target);
      }
    });
  }, {
    threshold: 0.1,
    rootMargin: '0px 0px -50px 0px'
  });

  // Observe all fade-in elements
  document.querySelectorAll('.fade-in, .fade-in-up').forEach(el => {
    observer.observe(el);
  });
}

// 8. FAQ Accordion (for collapse/expand)
function initFAQAccordion() {
  const questions = document.querySelectorAll('.faq-question');

  questions.forEach(question => {
    question.addEventListener('click', () => {
      const currentlyActive = document.querySelector('.faq-question.active');
      if (currentlyActive && currentlyActive !== question) {
        currentlyActive.classList.remove('active');
        currentlyActive.nextElementSibling.classList.remove('active');
      }
      question.classList.toggle('active');
      question.nextElementSibling.classList.toggle('active');
    });
  });
}

// 9. Report Issue Page Specific
function initReportIssuePage() {
  // This is handled inline in the HTML for the system detection
  // Additional enhancements can be added here if needed
  const form = document.getElementById('issueForm');
  if (form) {
    // Add visual feedback for form interactions
    form.addEventListener('input', (e) => {
      e.target.classList.add('touching');
      setTimeout(() => e.target.classList.remove('touching'), 1000);
    });
  }
}

// Interactive Hero Mockup Card Demo
function initMockupApprovalDemo() {
  const approveBtn = document.getElementById('mockup-approve-btn');
  const rejectBtn = document.getElementById('mockup-reject-btn');
  const card = document.querySelector('.mockup-approval-card');
  if (!approveBtn || !rejectBtn || !card) return;

  approveBtn.addEventListener('click', (e) => {
    e.preventDefault();
    card.style.borderColor = 'rgba(48, 209, 88, 0.6)';
    card.style.background = 'rgba(12, 32, 22, 0.95)';
    card.innerHTML = `
      <div style="font-size: 0.74rem; color: #30d158; font-weight: 700; display: flex; align-items: center; gap: 6px;">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
        Action Approved &amp; Executed
      </div>
      <div style="font-size: 0.72rem; color: #a7f3d0; margin-top: 4px; font-family: var(--font-mono);">
        Deleted: <code>src/temp_cache/</code> (4 files, ~12 KB cleared)
      </div>
      <button class="mockup-btn-reject" style="margin-top: 8px; font-size: 0.68rem; padding: 2px 8px;" id="mockup-reset-btn">Reset Demo</button>
    `;
    document.getElementById('mockup-reset-btn')?.addEventListener('click', () => {
      location.reload();
    });
  });

  rejectBtn.addEventListener('click', (e) => {
    e.preventDefault();
    card.style.borderColor = 'rgba(239, 68, 68, 0.5)';
    card.style.background = 'rgba(32, 16, 20, 0.95)';
    card.innerHTML = `
      <div style="font-size: 0.74rem; color: #f87171; font-weight: 700; display: flex; align-items: center; gap: 6px;">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        Action Rejected &amp; Cancelled
      </div>
      <div style="font-size: 0.72rem; color: #fca5a5; margin-top: 4px;">
        Operation blocked by user. Workspace boundaries remained safe.
      </div>
      <button class="mockup-btn-reject" style="margin-top: 8px; font-size: 0.68rem; padding: 2px 8px;" id="mockup-reset-btn-2">Reset Demo</button>
    `;
    document.getElementById('mockup-reset-btn-2')?.addEventListener('click', () => {
      location.reload();
    });
  });
}

// 10. Dynamic GitHub Release & Asset Sync
async function initGitHubReleaseSync() {
  let releaseData = null;
  try {
    const res = await fetch('https://api.github.com/repos/daxp472/Orbital-X/releases/latest', {
      headers: { 'Accept': 'application/vnd.github+json' }
    });
    if (res.ok) {
      releaseData = await res.json();
    }
  } catch (e) {
    console.info('GitHub API fetch failed, falling back to version.json:', e.message);
  }

  if (!releaseData) {
    try {
      const fallbackRes = await fetch('version.json');
      if (fallbackRes.ok) {
        const v = await fallbackRes.json();
        releaseData = {
          tag_name: v.tag || 'v2.7.0',
          published_at: v.release_date || '2026-12-15',
          assets: [
            { name: 'Orbital.X_2.7.0_x64-setup.exe', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_x64-setup.exe', size: 8205709 },
            { name: 'Orbital.X_2.7.0_x64_en-US.msi', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_x64_en-US.msi', size: 11200000 },
            { name: 'Orbital-X-Portable.zip', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital-X-Portable.zip', size: 122036745 },
            { name: 'Orbital.X_2.7.0_portable_win64.zip', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_portable_win64.zip', size: 10500000 },
            { name: 'orbital-x.exe', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/orbital-x.exe', size: 25533440 },
            { name: 'Orbital.X_2.7.0_aarch64.dmg', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_aarch64.dmg', size: 11324841 },
            { name: 'Orbital.X_aarch64.app.tar.gz', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_aarch64.app.tar.gz', size: 10663611 },
            { name: 'Orbital.X_2.7.0_amd64.AppImage', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_amd64.AppImage', size: 92174840 },
            { name: 'Orbital.X_2.7.0_amd64.deb', browser_download_url: 'https://github.com/daxp472/Orbital-X/releases/download/v2.7.0/Orbital.X_2.7.0_amd64.deb', size: 12771138 }
          ]
        };
      }
    } catch (_) {}
  }

  if (!releaseData) return;

  const tag = releaseData.tag_name || 'v2.6.0';
  const cleanTag = tag.replace(/^v/, '');
  const pubDate = releaseData.published_at
    ? new Date(releaseData.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : 'Dec 2, 2026';

  document.querySelectorAll('[data-gh-tag]').forEach(el => el.textContent = tag);
  document.querySelectorAll('[data-gh-ver]').forEach(el => el.textContent = cleanTag);
  document.querySelectorAll('[data-gh-date]').forEach(el => el.textContent = pubDate);

  if (Array.isArray(releaseData.assets)) {
    releaseData.assets.forEach(asset => {
      const mb = (asset.size / (1024 * 1024)).toFixed(1) + ' MB';
      document.querySelectorAll(`[data-gh-asset="${asset.name}"]`).forEach(link => {
        if (asset.browser_download_url) link.href = asset.browser_download_url;
      });
      document.querySelectorAll(`[data-gh-size="${asset.name}"]`).forEach(span => {
        span.textContent = mb;
      });
    });
  }
}

// 11. Documentation Quick-Search (Client-Side Indexing, / & Ctrl+K)
function initDocsSearch() {
  const input = document.getElementById('docs-search-input');
  const resultsEl = document.getElementById('docs-search-results');
  const clearBtn = document.getElementById('docs-search-clear');
  const kbdBadge = document.getElementById('docs-search-kbd');
  const statusEl = document.getElementById('docs-search-status');
  const searchRoot = document.getElementById('docs-search');
  const contentRoot = document.querySelector('.docs-content');

  if (!input || !resultsEl || !searchRoot || !contentRoot) return;

  const isMac = /mac|iphone|ipad|ipod/i.test(
    navigator.platform || navigator.userAgent || ''
  );
  if (kbdBadge) {
    kbdBadge.textContent = isMac ? '⌘K' : 'Ctrl+K';
  }

  const MAX_QUERY_LEN = 120;
  const MAX_TOKENS = 10;
  const MAX_RESULTS = 15;
  const SNIPPET_RADIUS = 56;
  const HIGHLIGHT_DURATION_MS = 1800;

  const normalizeText = (value) => (value || '').replace(/\s+/g, ' ').trim();

  const buildDocsIndex = () => {
    const sections = Array.from(contentRoot.querySelectorAll('.docs-section[id]'));
    const entries = [];

    sections.forEach((section) => {
      const sectionId = section.id;
      const primaryHeading = section.querySelector('h1, h2');
      const sectionTitle = normalizeText(
        primaryHeading ? primaryHeading.textContent : sectionId
      );
      const blocks = Array.from(section.querySelectorAll('h1, h2, h3, h4, p'));

      blocks.forEach((el) => {
        if (el.closest('.sr-only') || el.classList.contains('sr-only')) return;
        const text = normalizeText(el.textContent);
        if (!text) return;

        const tag = el.tagName.toLowerCase();
        const isHeading = tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4';
        const level = isHeading ? parseInt(tag.charAt(1), 10) : 0;

        entries.push({
          el,
          sectionId,
          sectionTitle,
          isHeading,
          level,
          text,
          textLower: text.toLowerCase(),
          sectionTitleLower: sectionTitle.toLowerCase(),
          label: isHeading ? text : sectionTitle
        });
      });
    });

    return entries;
  };

  const indexEntries = buildDocsIndex();
  const navLinks = Array.from(
    document.querySelectorAll('.docs-nav-link[href^="#"]')
  );

  let currentResults = [];
  let activeIndex = -1;
  let isDropdownOpen = false;
  let highlightTimer = null;
  let highlightedEl = null;
  let resizeRafId = null;

  const isEditableTarget = (target) => {
    if (!target || target.nodeType !== 1) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(target.isContentEditable);
  };

  const tokenize = (raw) => {
    const cleaned = normalizeText(raw).slice(0, MAX_QUERY_LEN).toLowerCase();
    if (!cleaned) return { phrase: '', tokens: [] };
    const seen = new Set();
    const tokens = [];
    cleaned.split(' ').forEach((part) => {
      if (part && !seen.has(part) && tokens.length < MAX_TOKENS) {
        seen.add(part);
        tokens.push(part);
      }
    });
    return { phrase: cleaned, tokens };
  };

  const scoreEntry = (entry, phrase, tokens) => {
    const text = entry.textLower;
    let score = 0;
    let matchedTokens = 0;

    if (text.includes(phrase)) {
      score += entry.isHeading
        ? (text.startsWith(phrase) ? 120 : 100)
        : 45;
    }

    tokens.forEach((tok) => {
      if (text.includes(tok)) {
        matchedTokens += 1;
        score += entry.isHeading ? 22 : 10;
      }
    });

    if (matchedTokens === 0 && !text.includes(phrase)) {
      return 0;
    }

    if (matchedTokens === tokens.length) {
      score += entry.isHeading ? 50 : 24;
    }

    if (entry.isHeading) {
      score += Math.max(0, (5 - entry.level) * 6);
    }

    return score;
  };

  const searchIndex = (rawQuery) => {
    const { phrase, tokens } = tokenize(rawQuery);
    if (!phrase || !tokens.length) {
      return { phrase: '', tokens: [], hits: [] };
    }

    const bestBySection = new Map();
    const paragraphFallbackBySection = new Map();

    indexEntries.forEach((entry) => {
      const score = scoreEntry(entry, phrase, tokens);
      if (score <= 0) return;

      if (!entry.isHeading) {
        const prevPara = paragraphFallbackBySection.get(entry.sectionId);
        if (!prevPara || score > prevPara.score) {
          paragraphFallbackBySection.set(entry.sectionId, { entry, score });
        }
      }

      const existing = bestBySection.get(entry.sectionId);
      if (!existing || score > existing.score) {
        bestBySection.set(entry.sectionId, { entry, score });
      }
    });

    const hits = Array.from(bestBySection.values())
      .sort((a, b) => b.score - a.score || a.entry.sectionTitle.localeCompare(b.entry.sectionTitle))
      .slice(0, MAX_RESULTS)
      .map((item) => {
        const paraHit = paragraphFallbackBySection.get(item.entry.sectionId);
        const snippetEntry = item.entry.isHeading && paraHit
          ? paraHit.entry
          : item.entry;
        return {
          entry: item.entry,
          snippetText: snippetEntry.text,
          snippetIsHeading: snippetEntry.isHeading && !paraHit,
          score: item.score
        };
      });

    return { phrase, tokens, hits };
  };

  const buildHighlightedFragment = (text, tokens) => {
    const frag = document.createDocumentFragment();
    if (!text || !tokens.length) {
      frag.appendChild(document.createTextNode(text || ''));
      return frag;
    }

    const lower = text.toLowerCase();
    const ranges = [];

    tokens.forEach((tok) => {
      let start = 0;
      while (start < lower.length) {
        const idx = lower.indexOf(tok, start);
        if (idx === -1) break;
        ranges.push([idx, idx + tok.length]);
        start = idx + tok.length;
      }
    });

    if (!ranges.length) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }

    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i += 1) {
      const prev = merged[merged.length - 1];
      const curr = ranges[i];
      if (curr[0] <= prev[1]) {
        prev[1] = Math.max(prev[1], curr[1]);
      } else {
        merged.push(curr);
      }
    }

    let cursor = 0;
    merged.forEach(([start, end]) => {
      if (start > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, start)));
      }
      const mark = document.createElement('mark');
      mark.className = 'docs-search-mark';
      mark.textContent = text.slice(start, end);
      frag.appendChild(mark);
      cursor = end;
    });

    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }

    return frag;
  };

  const createSnippet = (text, phrase, tokens) => {
    const lower = text.toLowerCase();
    let matchIdx = lower.indexOf(phrase);
    if (matchIdx === -1) {
      for (let i = 0; i < tokens.length; i += 1) {
        const idx = lower.indexOf(tokens[i]);
        if (idx !== -1) {
          matchIdx = idx;
          break;
        }
      }
    }

    if (matchIdx === -1 || text.length <= SNIPPET_RADIUS * 2) {
      return text;
    }

    const start = Math.max(0, matchIdx - SNIPPET_RADIUS);
    const end = Math.min(text.length, matchIdx + phrase.length + SNIPPET_RADIUS);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    return `${prefix}${text.slice(start, end).trim()}${suffix}`;
  };

  const updateControlsVisibility = () => {
    const hasValue = input.value.length > 0;
    if (clearBtn) clearBtn.hidden = !hasValue;
    if (kbdBadge) kbdBadge.hidden = hasValue;
  };

  const syncResultsViewport = () => {
    if (!isDropdownOpen) return;
    const rect = resultsEl.getBoundingClientRect();
    const available = Math.floor(window.innerHeight - rect.top - 24);
    if (available > 120) {
      resultsEl.style.maxHeight = `${Math.min(available, 352)}px`;
    } else {
      resultsEl.style.maxHeight = '';
    }
  };

  const setActiveOption = (nextIdx) => {
    const options = Array.from(
      resultsEl.querySelectorAll('.docs-search-result-item')
    );
    if (!options.length) {
      activeIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }

    const clamped = ((nextIdx % options.length) + options.length) % options.length;
    activeIndex = clamped;

    options.forEach((opt, i) => {
      const selected = i === activeIndex;
      opt.classList.toggle('is-active', selected);
      opt.setAttribute('aria-selected', String(selected));
      if (selected) {
        input.setAttribute('aria-activedescendant', opt.id);
        opt.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const closeResults = () => {
    isDropdownOpen = false;
    activeIndex = -1;
    resultsEl.hidden = true;
    resultsEl.style.maxHeight = '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const announce = (message) => {
    if (statusEl) {
      statusEl.textContent = message;
    }
  };

  const setActiveSidebarLink = (sectionId) => {
    const hash = `#${sectionId}`;
    navLinks.forEach((link) => {
      link.classList.toggle('active', link.getAttribute('href') === hash);
    });
  };

  const clearTargetHighlight = () => {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (highlightedEl) {
      highlightedEl.classList.remove('docs-search-target-highlight');
      highlightedEl = null;
    }
  };

  const jumpToResult = (hit) => {
    if (!hit || !hit.entry || !hit.entry.el) return;

    const target = hit.entry.el;
    const sectionId = hit.entry.sectionId;
    const prefersReducedMotion = window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    closeResults();
    setActiveSidebarLink(sectionId);
    window.dispatchEvent(new CustomEvent('docs-search-jump', {
      detail: { sectionId }
    }));

    if (sectionId && window.history && typeof window.history.replaceState === 'function') {
      try {
        window.history.replaceState(null, '', `#${sectionId}`);
      } catch (_) {}
    }

    target.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'center'
    });

    clearTargetHighlight();
    target.classList.add('docs-search-target-highlight');
    highlightedEl = target;

    const hadTabIndex = target.hasAttribute('tabindex');
    if (!hadTabIndex) {
      target.setAttribute('tabindex', '-1');
      target.addEventListener(
        'blur',
        () => {
          target.removeAttribute('tabindex');
        },
        { once: true }
      );
    }
    target.focus({ preventScroll: true });

    highlightTimer = setTimeout(() => {
      clearTargetHighlight();
    }, HIGHLIGHT_DURATION_MS);
  };

  const renderEmptyState = () => {
    const empty = document.createElement('div');
    empty.className = 'docs-search-empty';
    empty.setAttribute('role', 'status');

    const iconNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(iconNS, 'svg');
    svg.setAttribute('class', 'docs-search-empty-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const circle = document.createElementNS(iconNS, 'circle');
    circle.setAttribute('cx', '11');
    circle.setAttribute('cy', '11');
    circle.setAttribute('r', '8');
    const line1 = document.createElementNS(iconNS, 'line');
    line1.setAttribute('x1', '21');
    line1.setAttribute('y1', '21');
    line1.setAttribute('x2', '16.65');
    line1.setAttribute('y2', '16.65');
    const line2 = document.createElementNS(iconNS, 'line');
    line2.setAttribute('x1', '8');
    line2.setAttribute('y1', '11');
    line2.setAttribute('x2', '14');
    line2.setAttribute('y2', '11');
    svg.appendChild(circle);
    svg.appendChild(line1);
    svg.appendChild(line2);

    const title = document.createElement('div');
    title.className = 'docs-search-empty-title';
    title.textContent = 'No matching sections found';

    const hint = document.createElement('div');
    hint.className = 'docs-search-empty-hint';
    hint.textContent = 'Try a different keyword or press Esc to close.';

    empty.appendChild(svg);
    empty.appendChild(title);
    empty.appendChild(hint);
    resultsEl.appendChild(empty);
  };

  const renderResults = (rawQuery) => {
    const trimmed = normalizeText(rawQuery);
    resultsEl.textContent = '';

    if (!trimmed) {
      currentResults = [];
      closeResults();
      announce('');
      return;
    }

    const { phrase, tokens, hits } = searchIndex(trimmed);
    currentResults = hits;
    activeIndex = -1;
    input.removeAttribute('aria-activedescendant');

    if (!hits.length) {
      renderEmptyState();
      isDropdownOpen = true;
      resultsEl.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      syncResultsViewport();
      announce('No matching sections found');
      return;
    }

    const meta = document.createElement('div');
    meta.className = 'docs-search-results-meta';
    meta.textContent = hits.length === 1
      ? '1 matching section'
      : `${hits.length} matching sections`;
    resultsEl.appendChild(meta);

    hits.forEach((hit, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'docs-search-result-item';
      btn.id = `docs-search-option-${idx}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', 'false');

      const header = document.createElement('div');
      header.className = 'docs-search-result-header';

      const title = document.createElement('span');
      title.className = 'docs-search-result-title';
      title.appendChild(
        buildHighlightedFragment(hit.entry.label, tokens)
      );

      const tag = document.createElement('span');
      tag.className = 'docs-search-result-tag';
      tag.textContent = hit.entry.isHeading ? 'Section' : 'Paragraph';

      header.appendChild(title);
      header.appendChild(tag);
      btn.appendChild(header);

      if (!hit.snippetIsHeading) {
        const snippet = document.createElement('span');
        snippet.className = 'docs-search-result-snippet';
        const snippetText = createSnippet(hit.snippetText, phrase, tokens);
        snippet.appendChild(buildHighlightedFragment(snippetText, tokens));
        btn.appendChild(snippet);
      }

      btn.addEventListener('mouseenter', () => {
        setActiveOption(idx);
      });
      btn.addEventListener('click', () => {
        jumpToResult(hit);
      });

      resultsEl.appendChild(btn);
    });

    isDropdownOpen = true;
    resultsEl.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    setActiveOption(0);
    syncResultsViewport();
    announce(
      hits.length === 1
        ? '1 matching section found'
        : `${hits.length} matching sections found`
    );
  };

  const focusSearchInput = () => {
    input.focus();
    input.select();
    if (normalizeText(input.value)) {
      renderResults(input.value);
    }
  };

  input.addEventListener('input', () => {
    updateControlsVisibility();
    renderResults(input.value);
  });

  input.addEventListener('focus', () => {
    if (normalizeText(input.value) && !isDropdownOpen) {
      renderResults(input.value);
    }
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isDropdownOpen && normalizeText(input.value)) {
        renderResults(input.value);
        return;
      }
      if (currentResults.length) {
        setActiveOption(activeIndex + 1);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (currentResults.length) {
        setActiveOption(activeIndex - 1);
      }
    } else if (e.key === 'Enter') {
      if (isDropdownOpen && currentResults.length) {
        e.preventDefault();
        const targetHit = currentResults[activeIndex >= 0 ? activeIndex : 0];
        jumpToResult(targetHit);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (isDropdownOpen) {
        closeResults();
      } else if (input.value) {
        input.value = '';
        updateControlsVisibility();
        announce('Search cleared');
      } else {
        input.blur();
      }
    }
  });

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      input.value = '';
      currentResults = [];
      updateControlsVisibility();
      closeResults();
      announce('Search cleared');
      input.focus();
    });
  }

  document.addEventListener('keydown', (e) => {
    const isCtrlOrCmdK = (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === 'k';

    if (isCtrlOrCmdK) {
      e.preventDefault();
      focusSearchInput();
      return;
    }

    if (
      e.key === '/' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !isEditableTarget(e.target)
    ) {
      e.preventDefault();
      focusSearchInput();
    }
  });

  document.addEventListener('click', (e) => {
    if (!searchRoot.contains(e.target) && isDropdownOpen) {
      closeResults();
    }
  });

  window.addEventListener('resize', () => {
    if (resizeRafId !== null) return;
    resizeRafId = window.requestAnimationFrame(() => {
      resizeRafId = null;
      syncResultsViewport();
    });
  });

  updateControlsVisibility();
}

// 12. Keyboard Shortcuts Cheat Sheet (OS toggle + search)
function initKeyboardShortcutsSheet() {
  const root = document.getElementById('kb-sheet');
  if (!root) return;

  const searchInput = document.getElementById('kb-sheet-search');
  const emptyEl = document.getElementById('kb-sheet-empty');
  const statusEl = document.getElementById('kb-sheet-status');
  const osButtons = Array.from(root.querySelectorAll('.kb-sheet-os-btn[data-os]'));
  const groups = Array.from(root.querySelectorAll('.kb-sheet-group'));
  const keyNodes = Array.from(root.querySelectorAll('.kb-keys[data-combo]'));
  const STORAGE_KEY = 'orbital_docs_kb_os';
  const MAX_QUERY_LEN = 80;

  const escapeHtml = (value) => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const detectOs = () => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === 'mac' || stored === 'win') return stored;
    } catch (_) { /* private mode / blocked storage */ }

    const platform = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
    return /mac|iphone|ipad|ipod/i.test(platform) ? 'mac' : 'win';
  };

  const persistOs = (os) => {
    try {
      localStorage.setItem(STORAGE_KEY, os);
    } catch (_) { /* ignore quota / privacy errors */ }
  };

  const comboParts = (combo, os) => {
    if (!combo) return [];
    return combo.split('+').map((part) => (
      os === 'mac' && part === 'Ctrl' ? 'Cmd' : part
    ));
  };

  const renderKeys = (os) => {
    keyNodes.forEach((node) => {
      const combo = node.getAttribute('data-combo') || '';
      const parts = comboParts(combo, os);
      node.innerHTML = parts.map((part, index) => {
        const plus = index === 0
          ? ''
          : '<span class="kb-plus" aria-hidden="true">+</span>';
        return `${plus}<kbd>${escapeHtml(part)}</kbd>`;
      }).join('');
    });
  };

  const setOs = (os) => {
    const next = os === 'mac' ? 'mac' : 'win';
    root.dataset.os = next;
    osButtons.forEach((btn) => {
      const selected = btn.dataset.os === next;
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.classList.toggle('is-active', selected);
    });
    renderKeys(next);
    persistOs(next);
    applyFilter();
  };

  const normalizeQuery = (raw) => {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LEN).toLowerCase();
  };

  const applyFilter = () => {
    const query = searchInput ? normalizeQuery(searchInput.value) : '';
    const os = root.dataset.os === 'mac' ? 'mac' : 'win';
    let visibleCount = 0;

    groups.forEach((group) => {
      const rows = Array.from(group.querySelectorAll('tbody tr'));
      let groupHits = 0;

      rows.forEach((row) => {
        const combo = row.querySelector('.kb-keys')?.getAttribute('data-combo') || '';
        const displayed = comboParts(combo, os).join('+').toLowerCase();
        const haystack = `${row.dataset.search || ''} ${combo} ${displayed} ${row.textContent}`.toLowerCase();
        const match = !query || haystack.includes(query);
        row.hidden = !match;
        if (match) groupHits += 1;
      });

      group.hidden = groupHits === 0;
      visibleCount += groupHits;
    });

    if (emptyEl) emptyEl.hidden = visibleCount > 0;

    if (statusEl) {
      if (!query) {
        statusEl.textContent = `Showing all ${visibleCount} shortcuts for ${os === 'mac' ? 'macOS' : 'Windows and Linux'}.`;
      } else if (visibleCount === 0) {
        statusEl.textContent = 'No keyboard shortcuts match the current search.';
      } else {
        statusEl.textContent = `${visibleCount} shortcut${visibleCount === 1 ? '' : 's'} match “${query}”.`;
      }
    }
  };

  osButtons.forEach((btn) => {
    btn.addEventListener('click', () => setOs(btn.dataset.os));
    btn.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const currentIndex = osButtons.indexOf(btn);
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = osButtons[(currentIndex + delta + osButtons.length) % osButtons.length];
      next.focus();
      setOs(next.dataset.os);
    });
  });

  if (searchInput) {
    searchInput.addEventListener('input', applyFilter);
    searchInput.addEventListener('search', applyFilter);
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && searchInput.value) {
        event.preventDefault();
        searchInput.value = '';
        applyFilter();
      }
    });
  }

  window.addEventListener('resize', () => {
    root.classList.toggle('is-compact', root.clientWidth < 640);
  });

  setOs(detectOs());
}

// 13. Interactive 4-Pillar Feature Showcase Tabs (index.html #64)
function initFeatureShowcaseTabs() {
  const widget = document.getElementById('feature-showcase-widget');
  if (!widget) return;

  const tabs = Array.from(widget.querySelectorAll('.feature-showcase-tab[data-showcase-tab]'));
  const panelsRoot = document.getElementById('feature-showcase-panels');
  const panels = Array.from(widget.querySelectorAll('.feature-showcase-panel[data-showcase-panel]'));
  const statusEl = document.getElementById('showcase-status');
  const fallbackEl = document.getElementById('showcase-empty-fallback');

  if (!tabs.length || !panels.length) {
    if (fallbackEl) fallbackEl.hidden = false;
    return;
  }

  const validKeys = new Set(panels.map((p) => p.dataset.showcasePanel).filter(Boolean));
  let activeKey = tabs[0].dataset.showcaseTab;
  let resizeRafId = null;

  const announce = (msg) => {
    if (statusEl) statusEl.textContent = msg;
  };

  const syncPanelsMinHeight = () => {
    if (!panelsRoot) return;
    panelsRoot.style.minHeight = '';
    let maxHeight = 0;

    panels.forEach((panel) => {
      const wasHidden = panel.hidden;
      if (wasHidden) {
        panel.hidden = false;
      }
      const h = panel.offsetHeight;
      if (h > maxHeight) maxHeight = h;
      if (wasHidden) {
        panel.hidden = true;
      }
    });

    if (maxHeight > 0) {
      panelsRoot.style.minHeight = `${maxHeight}px`;
    }
  };

  const activatePillar = (requestedKey, options = {}) => {
    const normalized = typeof requestedKey === 'string' ? requestedKey.trim().toLowerCase() : '';
    const resolvedKey = validKeys.has(normalized) ? normalized : tabs[0].dataset.showcaseTab;
    const isFallback = Boolean(normalized) && !validKeys.has(normalized);

    activeKey = resolvedKey;

    tabs.forEach((tab) => {
      const isSelected = tab.dataset.showcaseTab === resolvedKey;
      tab.classList.toggle('is-active', isSelected);
      tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      tab.setAttribute('tabindex', isSelected ? '0' : '-1');
      if (isSelected && options.focus) {
        tab.focus();
      }
    });

    panels.forEach((panel) => {
      panel.hidden = panel.dataset.showcasePanel !== resolvedKey;
    });

    if (fallbackEl) {
      fallbackEl.hidden = !isFallback;
    }

    const activeTab = tabs.find((t) => t.dataset.showcaseTab === resolvedKey);
    const activeTitle = activeTab?.querySelector('.feature-showcase-tab-title')?.textContent?.trim() || resolvedKey;
    announce(`Showing ${activeTitle} preview.`);
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      activatePillar(tab.dataset.showcaseTab);
    });

    tab.addEventListener('keydown', (event) => {
      let nextIndex = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (index + 1) % tabs.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = tabs.length - 1;
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activatePillar(tab.dataset.showcaseTab);
        return;
      }

      if (nextIndex !== null) {
        event.preventDefault();
        activatePillar(tabs[nextIndex].dataset.showcaseTab, { focus: true });
      }
    });
  });

  // Pillar 1: Slash command sub-preview switcher
  const agentCmdMap = {
    commit: {
      title: 'Smart Conventional Commit · Secret Scan Clean',
      badge: 'DEV MODE · READY',
      code: [
        '$ /commit',
        '• Scanned 2 staged files (docs/index.html, docs/app.js) — 0 leaked secrets',
        '• Generated message: feat(website): add interactive 4-pillar feature showcase tabs',
        '• Pre-commit Rust LSP diagnostics: 0 errors, 0 warnings',
      ].join('\n'),
    },
    pr: {
      title: 'Pull Request Brief · Auto-Summarized Diff',
      badge: 'PR BRIEF GENERATED',
      code: [
        '$ /pr',
        '• Title: feat(website): add interactive 4-pillar feature showcase (#64)',
        '• Summary: WAI-ARIA tablist + Agent, Diff & Terminal previews',
        '• Verification: 0 console errors · Orbit Dark / Nebula Light / Midnight Slate',
      ].join('\n'),
    },
    worktree: {
      title: 'Isolated Git Worktree · Parallel Branch Sandbox',
      badge: 'WORKTREE ACTIVE',
      code: [
        '$ /worktree create feat/lsp-shadow-sync',
        '• Created isolated worktree at ../.worktrees/feat-lsp-shadow-sync',
        '• Shared .git object store · clean build cache preserved',
        '• Ready for parallel subagent execution without touching main',
      ].join('\n'),
    },
    rewind: {
      title: 'Persistent Turn Checkpoints · Atomic Restore',
      badge: '3 SNAPSHOTS AVAILABLE',
      code: [
        '$ /rewind',
        '• Turn #14 (22:14) — src-tauri/src/policy.rs (+12 / -4) [Baseline Saved]',
        '• Turn #13 (22:09) — docs/index.html (+48 / -2)',
        '• Restoring a turn reverts edited files and removes newly created files cleanly',
      ].join('\n'),
    },
  };

  const agentBtns = Array.from(widget.querySelectorAll('[data-agent-cmd]'));
  const agentTitleEl = document.getElementById('showcase-agent-card-title');
  const agentBadgeEl = document.getElementById('showcase-agent-card-badge');
  const agentCodeEl = document.getElementById('showcase-agent-code');

  agentBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const cmdKey = btn.dataset.agentCmd;
      const spec = agentCmdMap[cmdKey];
      if (!spec) return;
      agentBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (agentTitleEl) agentTitleEl.textContent = spec.title;
      if (agentBadgeEl) agentBadgeEl.textContent = spec.badge;
      if (agentCodeEl) agentCodeEl.textContent = spec.code;
      announce(`Previewing ${cmdKey} slash command output.`);
    });
  });

  // Pillar 2: Interactive Diff Accept / Reject preview
  const acceptBtn = document.getElementById('showcase-diff-accept');
  const rejectBtn = document.getElementById('showcase-diff-reject');
  const diffStatusEl = document.getElementById('showcase-diff-status');
  const diffNoteEl = document.getElementById('showcase-diff-note');

  const setDiffState = (state) => {
    if (!diffStatusEl || !diffNoteEl) return;
    diffStatusEl.className = 'showcase-status-badge';
    if (state === 'accepted') {
      diffStatusEl.textContent = 'COMMITTED VIA 2PC';
      diffNoteEl.textContent = 'Shadow diff committed atomically · rust-analyzer 0 diagnostics';
      announce('Diff preview marked accepted.');
    } else if (state === 'rejected') {
      diffStatusEl.classList.add('is-danger');
      diffStatusEl.textContent = 'REVERTED TO BASELINE';
      diffNoteEl.textContent = 'Pre-turn Rust baseline restored · working tree unchanged';
      announce('Diff preview reverted to baseline.');
    } else {
      diffStatusEl.classList.add('is-info');
      diffStatusEl.textContent = 'PENDING REVIEW';
      diffNoteEl.textContent = 'VFS Shadow Buffer · 1 hunk (+3 / -1 lines)';
    }
  };

  acceptBtn?.addEventListener('click', () => {
    setDiffState(diffStatusEl?.textContent === 'COMMITTED VIA 2PC' ? 'pending' : 'accepted');
  });
  rejectBtn?.addEventListener('click', () => {
    setDiffState(diffStatusEl?.textContent === 'REVERTED TO BASELINE' ? 'pending' : 'rejected');
  });

  // Pillar 3: MCP Terminal Logs vs Server Cards switcher
  const mcpViewBtns = Array.from(widget.querySelectorAll('[data-mcp-view]'));
  const mcpTermEl = document.getElementById('showcase-mcp-terminal');
  const mcpCardsEl = document.getElementById('showcase-mcp-cards');

  mcpViewBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.mcpView;
      const showCards = view === 'servers';
      mcpViewBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (mcpTermEl) mcpTermEl.hidden = showCards;
      if (mcpCardsEl) mcpCardsEl.hidden = !showCards;
      announce(`Switched MCP preview to ${showCards ? 'Server Cards' : 'Terminal Logs'}.`);
    });
  });

  // Pillar 4: Portable USB OS Launcher Terminal switcher
  const portableMap = {
    win: [
      'E:\\Orbital-X-Portable> .\\launch-portable.bat',
      '[portable] Detected USB root: E:\\Orbital-X-Portable\\Data',
      '[portable] Bound config: Data\\mcp.json, Data\\memory.json, Data\\checkpoints\\',
      '[ollama] Connected to host http://127.0.0.1:11434 (qwen2.5-coder:7b)',
      '[ready] Orbital X v2.7.0 launched in 280ms · 0 bytes written to C:\\',
    ].join('\n'),
    mac: [
      '/Volumes/ORBITAL_X$ open "Orbital X.app" # or ./launch-mac.command',
      '[portable] Detected USB root: /Volumes/ORBITAL_X/Data',
      '[portable] Bound config: Data/mcp.json, Data/memory.json, Data/checkpoints/',
      '[ollama] Connected to host http://127.0.0.1:11434 (Apple Silicon Metal)',
      '[ready] Orbital X v2.7.0 launched · 0 files written to ~/Library',
    ].join('\n'),
    linux: [
      '/media/usb/Orbital-X-Portable$ ./launch-linux.sh',
      '[portable] Detected USB root: /media/usb/Orbital-X-Portable/Data',
      '[portable] Bound config: Data/mcp.json, Data/memory.json, Data/checkpoints/',
      '[ollama] Connected to host http://127.0.0.1:11434 (qwen2.5-coder:7b)',
      '[ready] Orbital X v2.7.0 AppImage active · 0 files written to ~/.config',
    ].join('\n'),
  };

  const portableBtns = Array.from(widget.querySelectorAll('[data-portable-os]'));
  const portableCodeEl = document.getElementById('showcase-portable-code');

  portableBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const osKey = btn.dataset.portableOs;
      const output = portableMap[osKey];
      if (!output) return;
      portableBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (portableCodeEl) portableCodeEl.textContent = output;
      announce(`Showing Portable USB terminal preview for ${btn.textContent.trim()}.`);
    });
  });

  // Expose safe programmatic selector for hash/query deep-link handling & edge-case tests
  const resolveRequestedPillar = () => {
    const hashMatch = (window.location.hash || '').match(/^#(?:showcase|pillar)-([a-z0-9-]+)$/i);
    if (hashMatch) return hashMatch[1];
    try {
      const params = new URLSearchParams(window.location.search);
      const queryPillar = params.get('pillar');
      if (queryPillar) return queryPillar.replace(/^pillar-/i, '');
    } catch (_) {}
    return tabs[0].dataset.showcaseTab;
  };

  activatePillar(resolveRequestedPillar());
  syncPanelsMinHeight();

  window.addEventListener('hashchange', () => {
    const hashMatch = (window.location.hash || '').match(/^#(?:showcase|pillar)-([a-z0-9-]+)$/i);
    if (hashMatch && validKeys.has(hashMatch[1].toLowerCase())) {
      activatePillar(hashMatch[1]);
    }
  });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(syncPanelsMinHeight).catch(() => {});
  }

  window.addEventListener('resize', () => {
    if (resizeRafId !== null) return;
    resizeRafId = window.requestAnimationFrame(() => {
      resizeRafId = null;
      syncPanelsMinHeight();
    });
  });
}

// 13. Versioned Changelog Timeline & Category Filter (whats-new.html #69)
async function initChangelogTimeline() {
  const section = document.getElementById('changelog-timeline');
  if (!section) return;

  const listEl = document.getElementById('timeline-list');
  const emptyEl = document.getElementById('timeline-empty');
  const emptyTitleEl = document.getElementById('timeline-empty-title');
  const emptyDescEl = document.getElementById('timeline-empty-desc');
  const countEl = document.getElementById('timeline-count');
  const statusEl = document.getElementById('timeline-status');
  const expandAllBtn = document.getElementById('timeline-expand-all');
  const collapseAllBtn = document.getElementById('timeline-collapse-all');
  const resetBtn = document.getElementById('timeline-reset-btn');
  const filterBtns = Array.from(section.querySelectorAll('.timeline-filter-pill[data-timeline-category]'));

  if (!listEl) return;

  const VALID_CATEGORIES = new Set(['all', 'ai', 'editor', 'security']);
  let activeCategory = 'all';
  let releases = [];

  const announce = (msg) => {
    if (statusEl) statusEl.textContent = msg;
  };

  const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const formatReleaseDate = (isoDate) => {
    if (!isoDate || typeof isoDate !== 'string') return '';
    const parsed = new Date(`${isoDate}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) return isoDate;
    return parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  };

  const showEmptyState = (title, desc) => {
    listEl.hidden = true;
    if (emptyTitleEl && title) emptyTitleEl.textContent = title;
    if (emptyDescEl && desc) emptyDescEl.textContent = desc;
    if (emptyEl) emptyEl.hidden = false;
    if (countEl) countEl.textContent = '0 releases';
  };

  const setEntryExpanded = (entry, expanded) => {
    const toggleBtn = entry.querySelector('.timeline-toggle-btn');
    const notesEl = entry.querySelector('.timeline-notes');
    const labelEl = entry.querySelector('.timeline-toggle-label');
    if (!toggleBtn || !notesEl) return;
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    notesEl.hidden = !expanded;
    if (labelEl) {
      labelEl.textContent = expanded ? 'Hide Notes' : 'Release Notes';
    }
  };

  const renderTimeline = () => {
    listEl.textContent = '';

    if (!Array.isArray(releases) || releases.length === 0) {
      showEmptyState('No release notes available', 'Structured release metadata in version.json is empty or unavailable.');
      announce('No release notes available.');
      return;
    }

    releases.forEach((rel, idx) => {
      const version = typeof rel?.version === 'string' && rel.version.trim() ? rel.version.trim() : `v0.${idx}.0`;
      const safeId = version.replace(/[^a-z0-9_-]/gi, '-');
      const items = Array.isArray(rel?.items) ? rel.items : [];
      const expanded = Boolean(rel?.expandedByDefault);

      const entry = document.createElement('article');
      entry.className = `timeline-entry${rel?.isModernEra ? ' is-modern' : ''}`;
      entry.dataset.version = version;
      entry.dataset.defaultExpanded = expanded ? 'true' : 'false';

      const notesHtml = items.map((item) => {
        const cat = VALID_CATEGORIES.has(item?.category) && item.category !== 'all' ? item.category : 'editor';
        const catLabel = item?.categoryLabel || (cat === 'ai' ? 'AI & Agent' : cat === 'security' ? 'Rust & Security' : 'Editor & UI');
        return `
          <div class="timeline-note-item" data-note-category="${escapeHtml(cat)}">
            <span class="timeline-cat-badge is-${escapeHtml(cat)}">${escapeHtml(catLabel)}</span>
            <h4 class="timeline-note-title">${escapeHtml(item?.title || 'Release update')}</h4>
            <p class="timeline-note-detail">${escapeHtml(item?.detail || '')}</p>
          </div>
        `;
      }).join('');

      entry.innerHTML = `
        <span class="timeline-marker" aria-hidden="true"></span>
        <div class="timeline-entry-top">
          <div class="timeline-entry-meta">
            <div class="timeline-badges">
              <span class="timeline-version-tag">${escapeHtml(version)}</span>
              ${rel?.tierLabel ? `<span class="timeline-era-badge">${escapeHtml(rel.tierLabel)}</span>` : ''}
              ${rel?.date ? `<time class="timeline-date" datetime="${escapeHtml(rel.date)}">${escapeHtml(formatReleaseDate(rel.date))}</time>` : ''}
            </div>
            <h3 class="timeline-entry-title">${escapeHtml(rel?.title || `${version} Release`)}</h3>
            <p class="timeline-entry-summary">${escapeHtml(rel?.summary || '')}</p>
          </div>
          <button
            type="button"
            class="timeline-toggle-btn"
            aria-expanded="${expanded ? 'true' : 'false'}"
            aria-controls="timeline-notes-${escapeHtml(safeId)}"
          >
            <span class="timeline-toggle-label">${expanded ? 'Hide Notes' : 'Release Notes'}</span>
            <svg class="timeline-toggle-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
        </div>
        <div class="timeline-notes" id="timeline-notes-${escapeHtml(safeId)}" ${expanded ? '' : 'hidden'}>
          ${notesHtml}
        </div>
      `;

      const toggleBtn = entry.querySelector('.timeline-toggle-btn');
      toggleBtn?.addEventListener('click', () => {
        const isOpen = toggleBtn.getAttribute('aria-expanded') === 'true';
        setEntryExpanded(entry, !isOpen);
        announce(`${version} release notes ${!isOpen ? 'expanded' : 'collapsed'}.`);
      });

      listEl.appendChild(entry);
    });

    applyCategoryFilter(activeCategory);
  };

  const applyCategoryFilter = (requestedCategory) => {
    const normalized = typeof requestedCategory === 'string' ? requestedCategory.trim().toLowerCase() : 'all';
    activeCategory = VALID_CATEGORIES.has(normalized) ? normalized : 'all';

    filterBtns.forEach((btn) => {
      const isSelected = btn.dataset.timelineCategory === activeCategory;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    });

    const entries = Array.from(listEl.querySelectorAll('.timeline-entry'));
    let visibleReleases = 0;
    let visibleNotes = 0;

    entries.forEach((entry) => {
      const notes = Array.from(entry.querySelectorAll('.timeline-note-item'));
      let matchesInEntry = 0;

      notes.forEach((note) => {
        const cat = note.dataset.noteCategory;
        const match = activeCategory === 'all' || cat === activeCategory;
        note.hidden = !match;
        if (match) matchesInEntry += 1;
      });

      const showEntry = matchesInEntry > 0;
      entry.hidden = !showEntry;
      if (showEntry) {
        visibleReleases += 1;
        visibleNotes += matchesInEntry;
        const shouldExpand = activeCategory !== 'all' || entry.dataset.defaultExpanded === 'true';
        setEntryExpanded(entry, shouldExpand);
      }
    });

    if (visibleReleases === 0) {
      showEmptyState(
        'No release highlights match this filter',
        'Try another category or reset to All to inspect the complete Orbital X version history.'
      );
      announce('No release highlights match the active category.');
      return;
    }

    listEl.hidden = false;
    if (emptyEl) emptyEl.hidden = true;
    if (countEl) {
      countEl.textContent = `${visibleReleases} release${visibleReleases === 1 ? '' : 's'} · ${visibleNotes} highlight${visibleNotes === 1 ? '' : 's'}`;
    }
    announce(`Showing ${visibleReleases} releases and ${visibleNotes} highlights.`);
  };

  filterBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => applyCategoryFilter(btn.dataset.timelineCategory));
    btn.addEventListener('keydown', (event) => {
      let nextIdx = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIdx = (idx + 1) % filterBtns.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIdx = (idx - 1 + filterBtns.length) % filterBtns.length;
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = filterBtns.length - 1;
      }
      if (nextIdx !== null) {
        event.preventDefault();
        filterBtns[nextIdx].focus();
        applyCategoryFilter(filterBtns[nextIdx].dataset.timelineCategory);
      }
    });
  });

  expandAllBtn?.addEventListener('click', () => {
    listEl.querySelectorAll('.timeline-entry:not([hidden])').forEach((entry) => setEntryExpanded(entry, true));
    announce('Expanded all visible release notes.');
  });

  collapseAllBtn?.addEventListener('click', () => {
    listEl.querySelectorAll('.timeline-entry:not([hidden])').forEach((entry) => setEntryExpanded(entry, false));
    announce('Collapsed all visible release notes.');
  });

  resetBtn?.addEventListener('click', () => {
    applyCategoryFilter('all');
    filterBtns[0]?.focus();
  });

  try {
    const res = await fetch('version.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    releases = Array.isArray(payload?.releases) ? payload.releases : [];
  } catch (err) {
    console.warn('Could not load version.json timeline:', err);
    releases = [];
  }

  const params = new URLSearchParams(window.location.search);
  const initialCat = params.get('category') || 'all';
  activeCategory = VALID_CATEGORIES.has(initialCat.toLowerCase()) ? initialCat.toLowerCase() : 'all';
  renderTimeline();
}
