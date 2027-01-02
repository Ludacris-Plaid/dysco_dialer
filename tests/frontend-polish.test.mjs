import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_DESTINATION, destinationDraft, formatDestination, appendDestinationDigit, deleteDestinationDigit, validDestinationNumber, editDestination } from '../public/phone-number.js';
import { guideChapters } from '../public/user-guide.js';

test('NANP prefix and dashes are shown progressively but not sent to the API', () => {
  let draft=DEFAULT_DESTINATION;
  assert.equal(formatDestination(draft),'+1');
  for(const digit of '2025550148') draft=appendDestinationDigit(draft,digit);
  assert.equal(formatDestination(draft),'+1 202-555-0148');
  assert.equal(destinationDraft(formatDestination(draft)),'+12025550148');
  assert.equal(validDestinationNumber(draft),true);
  assert.equal(validDestinationNumber('+1202555'),false);
});
test('delete +1 then enter an international number without implicit US rewriting', () => {
  let draft=deleteDestinationDigit(DEFAULT_DESTINATION);
  assert.equal(draft,'+');
  draft=deleteDestinationDigit(draft);
  assert.equal(draft,'');
  for(const digit of '442079460958') draft=appendDestinationDigit(draft,digit);
  assert.equal(formatDestination(draft),'+442079460958');
  assert.equal(validDestinationNumber(draft),true);
  assert.equal(destinationDraft('+442079460958'),'+442079460958');
  assert.equal(destinationDraft('+4420794600'),'+4420794600');
  assert.equal(validDestinationNumber('+1234567890123456'),false);
  assert.equal(validDestinationNumber('+4412345678901234'),false);
});
test('backspace removes digits without keeping stale display dashes', () => {
  assert.equal(formatDestination(deleteDestinationDigit('+1202555')),'+1 202-55');
  assert.equal(formatDestination(deleteDestinationDigit('+1202')),'+1 20');
  assert.equal(formatDestination(deleteDestinationDigit('+1')),'+');
  assert.equal(appendDestinationDigit('+441234567890123','4'),'+441234567890123');
});
test('native Classic input preserves formatting and handles backspacing over a separator', () => {
  const typed=editDestination('+1 2025',7,'+1202','insertText');
  assert.deepEqual(typed,{draft:'+12025',display:'+1 202-5',caret:8});
  const deleted=editDestination('+1 202555',6,'+1202555','deleteContentBackward');
  assert.equal(deleted.draft,'+120555');
  const replaced=editDestination('+442079460958',13,'+1','insertFromPaste');
  assert.equal(replaced.draft,'+442079460958');
});
test('guide offers billing, international dialing and cloud workflow with honest metering status', () => {
  const pages=guideChapters({cloudEnabled:true,meterConfigured:false});
  assert.equal(pages.length,9);
  assert.ok(pages.find(p=>p.key==='dial').steps.some(s=>s.join(' ').includes('+44 20 7946 0958')));
  assert.match(pages.find(p=>p.key==='kyc').note,/unmetered/);
  assert.match(pages.find(p=>p.key==='kyc').note,/not billable/);
  assert.match(pages.find(p=>p.key==='calls').steps.flat().join(' '),/\$0\.50\/min/);
  assert.ok(pages.find(p=>p.key==='map').demo);
  assert.ok(!pages.some(p=>p.key==='admin'));
  assert.equal(guideChapters({admin:true}).at(-1).key,'admin');
});
test('the dialer loads viewport styling and the user guide', () => {
  {
    const path='public/index.html';
    const html=readFileSync(path,'utf8');
    assert.match(html,/\/viewport\.css/);
    assert.match(html,/\/user-guide\.css/);
    assert.match(html,/viewport-fit=cover/);
  }
  const css=readFileSync('public/ghost/polish.css','utf8');
  assert.match(css,/container-name: dialer-viewport/);
  assert.match(css,/grid-template-rows: repeat\(4, minmax\(var\(--key-min\), 1fr\)\)/);
  assert.match(css,/overflow-y: auto/);
  assert.match(readFileSync('public/viewport.css','utf8'),/--tg-viewport-stable-height/);
  assert.match(readFileSync('public/ghost/app.js','utf8'),/case 'user-guide': openUserGuide/);
  assert.doesNotMatch(readFileSync("public/index.html","utf8"),/Classic UI/);
});
