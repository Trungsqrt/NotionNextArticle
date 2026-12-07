import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  handleMockExamKeyDown,
  handlePracticeKeyDown,
  isEditableTarget,
  isInsideDialog,
  isPointerFocusedStudyOption,
  isStudyOptionTarget,
  shouldIgnoreStudyShortcut,
  shouldYieldToFocusedControl,
} from '../../lib/study/keyboard'
import { handleResultReviewKeyDown } from '../../lib/study/result-review'

interface MockElementOptions {
  tagName: string
  isContentEditable?: boolean
  role?: string
  attributes?: Record<string, string>
  matchedSelectors?: string[]
  closestMap?: Record<string, MockElement | null>
}

interface MockElement {
  tagName: string
  isContentEditable: boolean
  getAttribute: (name: string) => string | null
  matches: (selector: string) => boolean
  closest: (selector: string) => MockElement | null
}

function makeEl(opts: MockElementOptions): MockElement {
  const matched = new Set(opts.matchedSelectors || [])
  const closestMap = opts.closestMap || {}
  const attrs = opts.attributes || {}
  const el: MockElement = {
    tagName: opts.tagName,
    isContentEditable: Boolean(opts.isContentEditable),
    getAttribute(name: string) {
      if (name in attrs) return attrs[name]
      if (name === 'role') return opts.role ?? null
      return null
    },
    matches(selector: string) {
      return matched.has(selector)
    },
    closest(selector: string) {
      if (selector in closestMap) return closestMap[selector]
      for (const [key, val] of Object.entries(closestMap)) {
        if (selector.includes(key)) return val
      }
      return null
    },
  }
  return el
}

function makeOptionButton(opts: { focusVisible?: boolean; pointerFocused?: boolean } = {}): MockElement {
  const matchedSelectors = ['[data-study-option="true"]']
  if (opts.focusVisible) matchedSelectors.push(':focus-visible')
  const attributes: Record<string, string> = { 'data-study-option': 'true' }
  if (opts.pointerFocused) attributes['data-study-focus-source'] = 'pointer'
  const btn = makeEl({
    tagName: 'BUTTON',
    matchedSelectors,
    attributes,
  })
  btn.closest = (sel: string) =>
    sel.includes('button') || sel.includes('data-study-option') ? btn : null
  return btn
}

function makeKeyEvent(key: string, overrides: Partial<{
  target: unknown
  repeat: boolean
  defaultPrevented: boolean
  shiftKey: boolean
}> = {}) {
  let prevented = false
  return {
    key,
    repeat: overrides.repeat ?? false,
    defaultPrevented: overrides.defaultPrevented ?? false,
    shiftKey: overrides.shiftKey ?? false,
    target: overrides.target,
    preventDefault() {
      prevented = true
    },
    get wasPrevented() {
      return prevented
    },
  }
}

test('shouldIgnoreStudyShortcut ignores repeat, defaultPrevented, IME composition, and modifiers', () => {
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter' }), false)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter', repeat: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'ArrowRight', defaultPrevented: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter', isComposing: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter', keyCode: 229 }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'ArrowLeft', altKey: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'ArrowLeft', metaKey: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter', ctrlKey: true }), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'ArrowRight', shiftKey: true }), true)
})

test('isEditableTarget detects form inputs, contentEditable, and ARIA textbox roles', () => {
  assert.equal(isEditableTarget(makeEl({ tagName: 'INPUT' }) as unknown as EventTarget), true)
  assert.equal(isEditableTarget(makeEl({ tagName: 'TEXTAREA' }) as unknown as EventTarget), true)
  assert.equal(isEditableTarget(makeEl({ tagName: 'SELECT' }) as unknown as EventTarget), true)
  assert.equal(
    isEditableTarget(makeEl({ tagName: 'DIV', isContentEditable: true }) as unknown as EventTarget),
    true
  )
  assert.equal(
    isEditableTarget(makeEl({ tagName: 'DIV', role: 'textbox' }) as unknown as EventTarget),
    true
  )
  assert.equal(isEditableTarget(makeEl({ tagName: 'BODY' }) as unknown as EventTarget), false)
  assert.equal(isEditableTarget(null), false)
})

test('isInsideDialog ignores events originating inside dialog or aria-modal containers', () => {
  const dialog = makeEl({ tagName: 'DIALOG' })
  const childInDialog = makeEl({
    tagName: 'DIV',
    closestMap: { dialog: dialog },
  })
  assert.equal(isInsideDialog(childInDialog as unknown as EventTarget), true)
  assert.equal(
    shouldIgnoreStudyShortcut({ key: 'Enter', target: childInDialog as unknown as EventTarget }),
    true
  )
  assert.equal(isInsideDialog(makeEl({ tagName: 'MAIN' }) as unknown as EventTarget), false)
})

test('shouldYieldToFocusedControl respects keyboard-focused buttons, links, and arrow widgets', () => {
  // Keyboard-focused unrelated button (:focus-visible) yields on Enter and Space
  const kbButton = makeEl({
    tagName: 'BUTTON',
    matchedSelectors: [':focus-visible'],
  })
  kbButton.closest = (sel: string) => (sel.includes('button') ? kbButton : null)
  assert.equal(shouldYieldToFocusedControl(kbButton as unknown as EventTarget, 'Enter'), true)
  assert.equal(shouldYieldToFocusedControl(kbButton as unknown as EventTarget, ' '), true)
  assert.equal(shouldYieldToFocusedControl(kbButton as unknown as EventTarget, 'ArrowRight'), false)

  // Keyboard-focused answer option ([data-study-option="true"] + :focus-visible):
  // Enter runs Smart Enter (does not yield), while Space still yields for native option toggle
  const kbOptionButton = makeEl({
    tagName: 'BUTTON',
    matchedSelectors: [':focus-visible', '[data-study-option="true"]'],
  })
  kbOptionButton.closest = (sel: string) => (sel.includes('button') ? kbOptionButton : null)
  assert.equal(shouldYieldToFocusedControl(kbOptionButton as unknown as EventTarget, 'Enter'), false)
  assert.equal(shouldIgnoreStudyShortcut({ key: 'Enter', target: kbOptionButton }), false)
  assert.equal(shouldYieldToFocusedControl(kbOptionButton as unknown as EventTarget, ' '), true)
  assert.equal(shouldIgnoreStudyShortcut({ key: ' ', target: kbOptionButton }), true)

  // Mouse-clicked answer option ([data-study-option="true"], not :focus-visible):
  // Enter and Space both allow Study Room shortcuts
  const mouseOptionButton = makeEl({
    tagName: 'BUTTON',
    matchedSelectors: ['[data-study-option="true"]'],
  })
  mouseOptionButton.closest = (sel: string) => (sel.includes('button') ? mouseOptionButton : null)
  assert.equal(shouldYieldToFocusedControl(mouseOptionButton as unknown as EventTarget, 'Enter'), false)
  assert.equal(shouldYieldToFocusedControl(mouseOptionButton as unknown as EventTarget, ' '), false)

  // Mouse-clicked button (not :focus-visible) allows Study Room Enter/Space shortcuts
  const mouseButton = makeEl({ tagName: 'BUTTON' })
  mouseButton.closest = (sel: string) => (sel.includes('button') ? mouseButton : null)
  assert.equal(shouldYieldToFocusedControl(mouseButton as unknown as EventTarget, 'Enter'), false)
  assert.equal(shouldYieldToFocusedControl(mouseButton as unknown as EventTarget, ' '), false)

  // Link always yields on Enter
  const link = makeEl({ tagName: 'A' })
  link.closest = (sel: string) => (sel.includes('a[href]') ? link : null)
  assert.equal(shouldYieldToFocusedControl(link as unknown as EventTarget, 'Enter'), true)

  // Tablist yields on ArrowLeft / ArrowRight
  const tablistChild = makeEl({
    tagName: 'BUTTON',
    closestMap: { 'role="tablist"': makeEl({ tagName: 'DIV', role: 'tablist' }) },
  })
  assert.equal(
    shouldYieldToFocusedControl(tablistChild as unknown as EventTarget, 'ArrowLeft'),
    true
  )
  assert.equal(
    shouldYieldToFocusedControl(tablistChild as unknown as EventTarget, 'ArrowRight'),
    true
  )
})

test('Practice Mode Space & Enter shortcuts distinguish mouse-clicked vs Tab-focused answer options', () => {
  // 1. Mouse-clicked option (even when browser elevates :focus-visible on keydown):
  //    Space -> Check Answer (prevents native toggle); Enter -> Next without requiring Check Answer
  const pointerOption = makeOptionButton({ focusVisible: true, pointerFocused: true })
  assert.equal(isStudyOptionTarget(pointerOption), true)
  assert.equal(isPointerFocusedStudyOption(pointerOption), true)
  assert.equal(shouldYieldToFocusedControl(pointerOption, ' '), false)
  assert.equal(shouldYieldToFocusedControl(pointerOption, 'Enter'), false)

  const checkedIds: string[] = []
  let nextCalls = 0
  let prevCalls = 0
  let finishCalls = 0

  // Mouse select (single or multi-select) -> Space -> Check Answer (selections untouched)
  const spaceCheckEv = makeKeyEvent(' ', { target: pointerOption })
  handlePracticeKeyDown(spaceCheckEv, {
    currentQuestionId: 'q-1',
    currentGraded: false,
    hasCurrentSelection: true,
    isChecking: false,
    isFinishing: false,
    canGoPrevious: false,
    canGoNext: true,
    showFinishPractice: false,
    canFinishPractice: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
    onCheckAnswer: (id) => checkedIds.push(id),
    onFinishPractice: () => { finishCalls += 1 },
  })
  assert.equal(spaceCheckEv.wasPrevented, true)
  assert.deepEqual(checkedIds, ['q-1'])
  assert.equal(nextCalls, 0)

  // Space again while already checked or checking -> NO duplicate request, no native toggle
  const spaceAfterCheck = makeKeyEvent(' ', { target: pointerOption })
  handlePracticeKeyDown(spaceAfterCheck, {
    currentQuestionId: 'q-1',
    currentGraded: true,
    hasCurrentSelection: true,
    isChecking: false,
    isFinishing: false,
    canGoPrevious: false,
    canGoNext: true,
    showFinishPractice: false,
    canFinishPractice: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
    onCheckAnswer: (id) => checkedIds.push(id),
    onFinishPractice: () => { finishCalls += 1 },
  })
  assert.equal(spaceAfterCheck.wasPrevented, true)
  assert.deepEqual(checkedIds, ['q-1'])

  const spaceWhileChecking = makeKeyEvent(' ', { target: pointerOption })
  handlePracticeKeyDown(spaceWhileChecking, {
    currentQuestionId: 'q-1',
    currentGraded: false,
    hasCurrentSelection: true,
    isChecking: true,
    isFinishing: false,
    canGoPrevious: false,
    canGoNext: true,
    showFinishPractice: false,
    canFinishPractice: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
    onCheckAnswer: (id) => checkedIds.push(id),
    onFinishPractice: () => { finishCalls += 1 },
  })
  assert.equal(spaceWhileChecking.wasPrevented, true)
  assert.deepEqual(checkedIds, ['q-1'])

  // 2. Mouse select -> Enter -> Next (without requiring Check Answer), across consecutive questions
  for (const qId of ['q-1', 'q-2', 'q-3']) {
    const enterEv = makeKeyEvent('Enter', { target: pointerOption })
    handlePracticeKeyDown(enterEv, {
      currentQuestionId: qId,
      currentGraded: false,
      hasCurrentSelection: true,
      isChecking: false,
      isFinishing: false,
      canGoPrevious: true,
      canGoNext: true,
      showFinishPractice: false,
      canFinishPractice: true,
      onPrevious: () => { prevCalls += 1 },
      onNext: () => { nextCalls += 1 },
      onCheckAnswer: (id) => checkedIds.push(id),
      onFinishPractice: () => { finishCalls += 1 },
    })
    assert.equal(enterEv.wasPrevented, true)
  }
  assert.equal(nextCalls, 3)

  // Key repeat is ignored (no duplicate check or skipping)
  const repeatSpace = makeKeyEvent(' ', { target: pointerOption, repeat: true })
  handlePracticeKeyDown(repeatSpace, {
    currentQuestionId: 'q-2',
    currentGraded: false,
    hasCurrentSelection: true,
    isChecking: false,
    isFinishing: false,
    canGoPrevious: true,
    canGoNext: true,
    showFinishPractice: false,
    canFinishPractice: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
    onCheckAnswer: (id) => checkedIds.push(id),
    onFinishPractice: () => { finishCalls += 1 },
  })
  assert.equal(repeatSpace.wasPrevented, false)
  assert.deepEqual(checkedIds, ['q-1'])

  // 3. Tab to an answer option (:focus-visible without pointer marker) -> Space yields natively!
  const tabOption = makeOptionButton({ focusVisible: true, pointerFocused: false })
  assert.equal(isPointerFocusedStudyOption(tabOption), false)
  assert.equal(shouldYieldToFocusedControl(tabOption, ' '), true)
  const tabSpaceEv = makeKeyEvent(' ', { target: tabOption })
  handlePracticeKeyDown(tabSpaceEv, {
    currentQuestionId: 'q-2',
    currentGraded: false,
    hasCurrentSelection: true,
    isChecking: false,
    isFinishing: false,
    canGoPrevious: true,
    canGoNext: true,
    showFinishPractice: false,
    canFinishPractice: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
    onCheckAnswer: (id) => checkedIds.push(id),
    onFinishPractice: () => { finishCalls += 1 },
  })
  assert.equal(tabSpaceEv.wasPrevented, false, 'Tab-focused option must keep native Space activation')
  assert.deepEqual(checkedIds, ['q-1'])
  assert.equal(prevCalls, 0)
  assert.equal(finishCalls, 0)
})

test('Mock Exam Enter navigation advances once from focused options, ignores repeat, and never submits or toggles on final question', () => {
  const examOption = makeOptionButton({ focusVisible: true, pointerFocused: false })
  let nextCalls = 0
  let prevCalls = 0

  // Click/focus exam answer -> Enter advances exactly once without toggling the option
  const enterQ1 = makeKeyEvent('Enter', { target: examOption })
  handleMockExamKeyDown(enterQ1, {
    canGoPrevious: false,
    canGoNext: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
  })
  assert.equal(enterQ1.wasPrevented, true)
  assert.equal(nextCalls, 1)

  // Key repeat does NOT skip questions
  const repeatEnter = makeKeyEvent('Enter', { target: examOption, repeat: true })
  handleMockExamKeyDown(repeatEnter, {
    canGoPrevious: true,
    canGoNext: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
  })
  assert.equal(nextCalls, 1)

  // Consecutive navigation works across multiple questions
  const enterQ2 = makeKeyEvent('Enter', { target: examOption })
  handleMockExamKeyDown(enterQ2, {
    canGoPrevious: true,
    canGoNext: true,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
  })
  assert.equal(nextCalls, 2)

  // Final question (canGoNext: false): Enter prevents option toggle and does NOT advance/submit
  const enterLast = makeKeyEvent('Enter', { target: examOption })
  handleMockExamKeyDown(enterLast, {
    canGoPrevious: true,
    canGoNext: false,
    onPrevious: () => { prevCalls += 1 },
    onNext: () => { nextCalls += 1 },
  })
  assert.equal(enterLast.wasPrevented, true)
  assert.equal(nextCalls, 2)

  // Space on keyboard-focused Mock Exam option still yields natively
  assert.equal(shouldYieldToFocusedControl(examOption, ' '), true)
  assert.equal(prevCalls, 0)
})

test('Result Review supports Enter, ArrowRight, and ArrowLeft within active filter while yielding to focused interactive controls', () => {
  const visited: number[] = []

  // Enter advances within filtered subset
  const enterEv = makeKeyEvent('Enter')
  handleResultReviewKeyDown(enterEv, {
    safeIndex: 0,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(enterEv.wasPrevented, true)
  assert.deepEqual(visited, [1])

  // ArrowRight advances to next item
  const rightEv = makeKeyEvent('ArrowRight')
  handleResultReviewKeyDown(rightEv, {
    safeIndex: 1,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(rightEv.wasPrevented, true)
  assert.deepEqual(visited, [1, 2])

  // Enter on last filtered item is a safe no-op
  const enterAtEnd = makeKeyEvent('Enter')
  handleResultReviewKeyDown(enterAtEnd, {
    safeIndex: 2,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(enterAtEnd.wasPrevented, false)
  assert.deepEqual(visited, [1, 2])

  // ArrowLeft moves back
  const leftEv = makeKeyEvent('ArrowLeft')
  handleResultReviewKeyDown(leftEv, {
    safeIndex: 2,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(leftEv.wasPrevented, true)
  assert.deepEqual(visited, [1, 2, 1])

  // Focused bookmark button (:focus-visible) retains native Enter activation
  const bookmarkBtn = makeEl({
    tagName: 'BUTTON',
    matchedSelectors: [':focus-visible'],
  })
  bookmarkBtn.closest = (sel: string) => (sel.includes('button') ? bookmarkBtn : null)
  const enterOnBookmark = makeKeyEvent('Enter', { target: bookmarkBtn })
  handleResultReviewKeyDown(enterOnBookmark, {
    safeIndex: 0,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(enterOnBookmark.wasPrevented, false)
  assert.deepEqual(visited, [1, 2, 1])

  // Link retains native Enter activation
  const link = makeEl({ tagName: 'A' })
  link.closest = (sel: string) => (sel.includes('a[href]') ? link : null)
  const enterOnLink = makeKeyEvent('Enter', { target: link })
  handleResultReviewKeyDown(enterOnLink, {
    safeIndex: 0,
    filteredLength: 3,
    onChangeIndex: (idx) => visited.push(idx),
  })
  assert.equal(enterOnLink.wasPrevented, false)
  assert.deepEqual(visited, [1, 2, 1])
})

test('Top sticky navigation sits above question content without duplication across Practice, Mock Exam, and Result Review', () => {
  const root = process.cwd()
  const views = [
    {
      file: path.join(root, 'components/study/practice/PracticeQuestionCard.tsx'),
      navMarker: 'aria-label="Question navigation"',
    },
    {
      file: path.join(root, 'components/study/exam/ExamActiveView.tsx'),
      navMarker: 'aria-label="Question navigation"',
    },
    {
      file: path.join(root, 'components/study/ResultReviewSection.tsx'),
      navMarker: 'aria-label="Review question navigation"',
    },
  ]

  for (const view of views) {
    const src = readFileSync(view.file, 'utf8')
    const navIdx = src.indexOf(view.navMarker)
    const promptIdx = src.indexOf('placement="question"')
    assert.ok(navIdx > -1, `${view.file} should render top navigation bar`)
    assert.ok(promptIdx > -1, `${view.file} should render question prompt`)
    assert.ok(navIdx < promptIdx, `${view.file} navigation must appear above question content`)
    assert.equal(
      src.split('← Previous').length - 1,
      1,
      `${view.file} should not duplicate Previous navigation controls`
    )
    assert.ok(
      src.includes('sticky top-14 z-20'),
      `${view.file} should offset sticky navigation below the fixed site header`
    )
  }

  // Mock Exam option buttons must carry data-study-option="true" for Smart Enter
  const examSrc = readFileSync(path.join(root, 'components/study/exam/ExamActiveView.tsx'), 'utf8')
  assert.ok(examSrc.includes('data-study-option="true"'))

  // Mobile fixed bottom navigation uses centered compact 48x48px icon buttons with safe-area padding
  const mobileBarSrc = readFileSync(path.join(root, 'components/study/StudyMobileNavBar.tsx'), 'utf8')
  assert.ok(mobileBarSrc.includes('flex items-center justify-center gap-3'))
  assert.ok(mobileBarSrc.includes('w-12 h-12'))
  assert.ok(mobileBarSrc.includes('w-5 h-5'))
  assert.ok(mobileBarSrc.includes('fixed inset-x-0 bottom-0'))
  assert.ok(mobileBarSrc.includes('env(safe-area-inset-bottom)'))

  for (const view of views) {
    const src = readFileSync(view.file, 'utf8')
    assert.ok(src.includes('<StudyMobileNavBar'), `${view.file} should use StudyMobileNavBar on mobile`)
    assert.ok(src.includes('hidden sm:flex'), `${view.file} should keep desktop top nav on sm:+`)
  }
})
