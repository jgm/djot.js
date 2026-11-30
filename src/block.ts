import { Event } from "./event";
import { Options, Warning } from "./options";
import { AttributeParser } from "./attributes";
import { pattern, find } from "./find";
import { InlineParser } from "./inline";

// Return array of list styles that match a marker.
// In ambiguous cases we return multiple values.
const getListStyles = function(marker: string): string[] {
  if (marker === "+" || marker === "-" || marker === "*" || marker === ":") {
    return [marker];
  } else if (/^[+*-] \[[Xx ]\]/.test(marker)) {
    return [marker[0] + "X"]; // task list - include marker for consistency
  } else if (/^[(]?[0-9]+[).]/.test(marker)) {
    return [marker.replace(/[0-9]+/, "1")];
  } else if (/^[(]?[ivxlcdm][).]/.test(marker)) {
    return [marker.replace(/[a-z]+/, "i"), marker.replace(/[a-z]+/, "a")];
  } else if (/^[(]?[IVXLCDM][).]/.test(marker)) {
    return [marker.replace(/[A-Z]+/, "I"), marker.replace(/[A-Z]+/, "A")];
  } else if (/^[(]?[ivxlcdm]+[).]/.test(marker)) {
    return [marker.replace(/[a-z]+/, "i")];
  } else if (/^[(]?[IVXLCDM]+[).]/.test(marker)) {
    return [marker.replace(/[A-Z]+/, "I")];
  } else if (/^[(]?[a-z][).]/.test(marker)) {
    return [marker.replace(/[a-z]/, "a")];
  } else if (/^[(]?[A-Z][).]/.test(marker)) {
    return [marker.replace(/[A-Z]/, "A")];
  } else { // doesn't match any list style
    return []
  }
}

const isSpaceOrTab = function(cp?: number) : boolean {
  return (cp === 32 || cp === 9);
}

const isEolChar = function(cp?: number) : boolean {
  return (cp === 10 || cp === 13);
}

const isWhitespace = function(cp?: number) : boolean {
  return isSpaceOrTab(cp) || isEolChar(cp);
}

const reEol = /[\r\n]/g;
// a CR that is not the first half of a CRLF
const reLoneCR = /\r(?!\n)/;

// Each pattern a block spec's `open` tries below begins with a character
// class, so a line whose first non-space character is outside that class
// cannot open that kind of block and the pattern need not be run at all.
// The specs declare their class here and it becomes a table with one slot
// per ASCII character and a last slot for everything else.  Only ASCII is
// spelled out, so a class must not reach beyond it -- no literal above
// \x7f, and none of \s, \S, \w, \W or \D, which match characters that are.
const startCharTable = function(cls : string) : Uint8Array {
  const re = new RegExp("^" + cls + "$");
  const table = new Uint8Array(129);
  for (let c = 0; c < 128; c++) {
    if (re.test(String.fromCharCode(c))) {
      table[c] = 1;
    }
  }
  return table;
}

const pattEndline = pattern("[ \\t]*\\r?\\n");
const isWordChar = function(c : number) : boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) ||
         (c >= 48 && c <= 57) || c === 95;
}
const reSpaceChar = /\s/;
// Whether a word followed by whitespace starts at pos, as /\w+\s/y would
// say, but without running a regex for every line.  Backtracking into the
// word can never help, since a shorter word is followed by a word character.
const startsWithWord = function(subject : string, pos : number) : boolean {
  let i = pos;
  while (isWordChar(subject.charCodeAt(i))) {
    i++;
  }
  if (i === pos || i >= subject.length) {
    return false;
  }
  const c = subject.charCodeAt(i);
  if (c < 128) {
    return c === 32 || (c >= 9 && c <= 13);
  }
  return reSpaceChar.test(subject[i]);
}
const pattNonWhitespace = pattern("[^ \\t\\r\\n]+");
const pattBlockquotePrefix = pattern("[>][ \\t\\r\\n]");
const startBlockquote = startCharTable("[>]");
const pattBangs = pattern("#+");
const startBangs = startCharTable("[#]");
const pattCodeFence = pattern("(~~~~*|````*)([ \\t]*)([^ \\t\\r\\n`]*)[ \\t]*\\r?\\n");
const startCodeFence = startCharTable("[~`]");
const pattRowSep = pattern("(:?)--*(:?)([ \\t]*\\|[ \\t]*)");
const pattNextBarOrTicks = pattern("[^`|\\r\\n]*(?:[|]|`+)");
const pattCaptionStart = pattern("\\^[ \\t]+");
const startCaption = startCharTable("[\\^]");
const pattFootnoteStart = pattern("\\[\\^([^\\]\\r\\n]+)\\]:[ \\t\\r\\n]");
const pattThematicBreak = pattern("[-*][ \t]*[-*][ \\t]*[-*][-* \\t]*\\r?\\n");
const startThematicBreak = startCharTable("[-*]");
const pattDivFence = pattern("(::::*)[ \\t]*\\r?\\n");
const pattDivFenceStart = pattern("(::::*)[ \\t]*");
const startDivFence = startCharTable("[:]");
const pattDivFenceEnd = pattern("([\\w_-]*)[ \\t]*\\r?\\n");
const pattReferenceDefinition = pattern("\\[([^\\]\\r\\n]*)\\]:([ \\t]+[^ \\t\\r\\n]*|)[\\r\\n]");
// shared by the footnote and reference definition patterns above
const startBracket = startCharTable("[\\[]");
const pattTableRow = pattern("(\\|[^\\r\\n]*\\|)[ \\t]*\\r?\\n");
const startTableRow = startCharTable("[|]");
const pattListMarker = pattern("(:?[-*+:]|\\([0-9]+\\)|[0-9]+[.)]|[ivxlcdmIVXLCDM]+[.)]|\\([ivxlcdmIVXLCDM]+\\)|[a-zA-Z][.)]|\\([a-zA-Z]\\))[ \\t\\r\\n]");
const pattTaskListMarker = pattern("[*+-] \\[[Xx ]\\][ \\t\\r\\n]");
// The list marker pattern leads with an alternation rather than a single
// class, so this is the union of the first character of each branch: the
// bullet and definition markers, the "(" the parenthesised ones open with,
// and a digit or letter for the numbered, roman and alphabetical ones.  The
// task list marker pattern leads with a subset of the bullets.
const startListMarker = startCharTable("[-*+:(0-9a-zA-Z]");
// the "{" of a block attribute
const startAttributes = startCharTable("[{]");

// The pattern that closes a fenced code block depends only on the fence that
// opened it, and a document generally fences every block the same way, so
// the patterns are kept rather than compiled afresh for each block.  Sharing
// one is safe for the same reason sharing the patterns above is: find assigns
// lastIndex before every match.
const closePatterns = new Map<string, RegExp>();
const closePatternFor = function(border : string) : RegExp {
  let patt = closePatterns.get(border);
  if (patt === undefined) {
    patt = pattern("(" + border + border.substring(0, 1) +
                   "*)[ \\t]*[\\r\\n]");
    closePatterns.set(border, patt);
  }
  return patt;
}

// How many events may pile up before the iterator drops the ones it has
// already handed over.  Dropping them after every line would keep the array
// smallest, but V8 then shrinks and regrows its backing store constantly,
// which on a document of many short blocks costs more than it saves; waiting
// for a batch makes that negligible while still keeping the array's size
// proportional to this many events rather than to the whole document.
const drainThreshold = 1024;

type EventIterator = {
  next: () => { value: Event, done: boolean };
}

enum ContentType {
  None = 0,
  Inline,
  Block,
  Text,
  Cells,
  Attributes,
  ListItem
}

type BlockSpec =
  {
    name: string,
    type: ContentType,
    content: ContentType,
    continue: (container: Container) => boolean,
    open: (spec: BlockSpec) => boolean,
    close: () => void
  }

// A spec the iterator tries when looking for a new container.  Only these
// need to say which characters they can start with; a paragraph opens
// wherever nothing else did, and is opened directly rather than through the
// loop below.
type StartSpec = BlockSpec & { startChars: Uint8Array }

class Container {
  name: string;
  type: ContentType;
  content: ContentType;
  continue: (container: Container) => boolean;
  close: () => void;
  indent: number;
  inlineParser: InlineParser | null;
  attributeParser: AttributeParser | null;
  extra: { [key: string]: any };

  constructor(spec: BlockSpec, extra: { [key: string]: any }) {
    this.name = spec.name;
    this.type = spec.type;
    this.content = spec.content;
    this.continue = spec.continue;
    this.close = spec.close;
    this.indent = 0;
    this.inlineParser = null;
    this.attributeParser = null;
    this.extra = extra;
  }
}

class EventParser {
  options: Options;
  warn: (warning : Warning) => void;
  subject: string;
  maxoffset: number;
  // whether the subject contains a CR that is not part of a CRLF, which
  // decides how getEol looks for the end of a line
  hasLoneCR: boolean;
  indent: number;
  startline: number;
  starteol: number;
  endeol: number;
  matches: Event[];
  containers: Container[];
  pos: number;
  lastMatchedContainer: number;
  finishedLine: boolean;
  returned: number;
  specs: StartSpec[];
  paraSpec: BlockSpec;
  // getListStyles results by marker.  A document repeats a few markers
  // over and over; keeping this per parser bounds it by the document.
  listStylesCache: Map<string, string[]>;

  constructor(subject: string, options: Options = {}) {
    // Ensure the subject ends with a newline character
    if (subject.charAt(subject.length - 1) !== '\n') {
      subject = subject + "\n";
    }
    this.subject = subject;
    this.maxoffset = subject.length - 1;
    // the lookahead costs real time on a large subject, so it only runs
    // when a plain scan has found a CR to begin with
    this.hasLoneCR = subject.indexOf("\r") !== -1 && reLoneCR.test(subject);
    this.options = options;
    this.warn = options.warn || (() => {});
    this.indent = 0;
    this.startline = 0;
    this.starteol = 0;
    this.endeol = 0;
    this.matches = [];
    this.containers = [];
    this.pos = 0;
    this.lastMatchedContainer = 0;
    this.finishedLine = false;
    this.returned = 0;
    this.listStylesCache = new Map();
    this.paraSpec =
    {
      name: "para",
      type: ContentType.Block,
      content: ContentType.Inline,
      continue: (container) => {
        if (!isWhitespace(this.subject.charCodeAt(this.pos))) {
          return true;
        } else {
          return false;
        }
      },
      open: (spec) => {
        this.addContainer(new Container(spec, {}));
        this.addMatch(this.pos, this.pos, "+para");
        return true;
      },
      close: () => {
        this.getInlineMatches();
        this.containers.pop();
        const last = this.matches[this.matches.length - 1]
        const ep = (last && last.endpos + 1) || this.pos;
        this.addMatch(ep, ep, "-para");
      }
    };

    this.specs = [
      {
        name: "block_quote",
        type: ContentType.Block,
        content: ContentType.Block,
        startChars: startBlockquote,
        continue: (container) => {
          if (this.find(pattBlockquotePrefix) !== null) {
            this.pos = this.pos + 1;
            return true;
          } else {
            return false;
          }
        },
        open: (spec) => {
          if (this.find(pattBlockquotePrefix) !== null) {
            this.addContainer(new Container(spec, {}));
            this.addMatch(this.pos, this.pos, "+block_quote");
            this.pos = this.pos + 1;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos, this.pos, "-block_quote");
        }
      },

      {
        name: "heading",
        type: ContentType.Block,
        content: ContentType.Inline,
        startChars: startBangs,
        continue: (container) => {
          const m = this.find(pattBangs);
          if (m && container.extra.level === (m.endpos - m.startpos + 1) &&
            isWhitespace(this.subject.charCodeAt(m.endpos + 1))) {
            this.pos = m.endpos + 1;
            return true;
          } else {
            return false;
          }
        },
        open: (spec) => {
          const m = this.find(pattBangs);
          if (m && isWhitespace(this.subject.charCodeAt(m.endpos + 1))) {
            const level = m.endpos - m.startpos + 1;
            this.addContainer(new Container(spec, { level: level }));
            this.addMatch(m.startpos, m.endpos, "+heading");
            this.pos = m.endpos + 1;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.getInlineMatches()
          this.containers.pop();
          const last = this.matches[this.matches.length - 1]
          const ep = (last && last.endpos + 1) || this.pos;
          this.addMatch(ep, ep, "-heading")
        }
      },

      {
        name: "caption",
        type: ContentType.Block,
        content: ContentType.Inline,
        startChars: startCaption,
        continue: (container) => {
          return !isWhitespace(this.subject.charCodeAt(this.pos));
        },
        open: (spec) => {
          const m = this.find(pattCaptionStart);
          if (m) {
            this.pos = m.endpos + 1;
            this.addContainer(new Container(spec, {}));
            this.addMatch(this.pos, this.pos, "+caption");
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.getInlineMatches();
          this.containers.pop();
          this.addMatch(this.pos - 1, this.pos - 1, "-caption");
        }
      },

      // should go before reference definitions
      {
        name: "footnote",
        type: ContentType.Block,
        content: ContentType.Block,
        startChars: startBracket,
        continue: (container) => {
          if (this.indent > (container.extra.indent || 0) ||
            this.pos === this.starteol) {
            return true;
          } else {
            return false;
          }
        },
        open: (spec) => {
          const m = this.find(pattFootnoteStart);
          if (m) {
            const sp = m.startpos;
            const ep = m.endpos;
            const label = m.captures[0];
            // adding container will close others
            this.addContainer(new Container(spec, {
              note_label: label,
              indent: this.indent
            }));
            this.addMatch(sp, sp, "+footnote");
            this.addMatch(sp + 2, ep - 3, "note_label");
            this.pos = ep;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos, this.pos, "-footnote");
        }
      },

      {
        name: "reference_definition",
        type: ContentType.Block,
        content: ContentType.None,
        startChars: startBracket,
        continue: (container) => {
          if (container.extra.indent >= this.indent) {
            return false;
          }
          const nws = this.find(pattNonWhitespace);
          if (this.pos < this.starteol &&
            nws && nws.endpos === this.starteol - 1) {
            this.addMatch(this.pos, this.starteol - 1, "reference_value");
            this.pos = this.starteol;
            return true;
          } else {
            return false;
          }
        },
        open: (spec) => {
          const m = this.find(pattReferenceDefinition);
          if (m) {
            const label = m.captures[0];
            const value = m.captures[1].trimStart();
            this.addContainer(new Container(spec,
              { key: label, indent: this.indent }));
            this.addMatch(m.startpos, m.startpos, "+reference_definition");
            this.addMatch(m.startpos, m.startpos + label.length + 1,
              "reference_key");
            if (value.length > 0) {
              this.addMatch(this.starteol - value.length, this.starteol - 1,
                "reference_value");
            }
            this.pos = this.starteol - 1;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos, this.pos, "-reference_definition");
        }
      },


      // should go before list_item_spec
      {
        name: "thematic_break",
        type: ContentType.Block,
        content: ContentType.None,
        startChars: startThematicBreak,
        continue: (container) => {
          return false;
        },
        open: (spec) => {
          const m = this.find(pattThematicBreak);
          if (m) {
            this.addContainer(new Container(spec, {}));
            this.addMatch(m.startpos, m.endpos, "thematic_break");
            this.pos = m.endpos;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          this.containers.pop();
        }
      },

      {
        name: "list",
        type: ContentType.Block,
        content: ContentType.ListItem,
        startChars: startListMarker,
        continue: (container) => {
          // TODO remove code duplication btw list and list_item
          if (this.indent > container.extra.indent ||
            this.pos === this.starteol) {
            return true;
          } else { // match a list item of the correct type
            const m = this.find(pattListMarker);
            if (m === null) {
              return false;
            }
            let marker = this.subject.substring(m.startpos, m.endpos);
            const mtask = this.find(pattTaskListMarker);
            if (mtask !== null) {
              marker = this.subject.substring(mtask.startpos, mtask.startpos + 5);
            }

            const styles = this.listStyles(marker);
            const newstyles: string[] = [];
            for (const style of container.extra.styles) {
              if (styles.includes(style)) {
                newstyles.push(style);
              }
            }
            if (newstyles.length > 0) {
              // narrow styles
              container.extra.styles = newstyles;
              return true;
            }
          }
          return false;
        },
        open: (spec) => {
          const m = this.find(pattListMarker);
          if (m === null) {
            return false;
          }
          const sp = m.startpos;
          const ep = m.endpos;
          let marker = this.subject.substring(sp, ep);

          const mtask = this.find(pattTaskListMarker);
          if (mtask !== null) {
            marker = this.subject.substring(mtask.startpos, mtask.startpos + 5);
          }

          // some items have ambiguous style
          const styles = this.listStyles(marker);
          if (styles.length === 0) {
            return false;
          }
          const data = { styles: styles, indent: this.indent };
          // adding container will close others
          this.addContainer(new Container(spec, data));
          let annot = "+list";
          for (const style of styles) {
            annot = annot + "|" + style;
          }
          this.addMatch(sp, ep - 1, annot);
          return true;
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos, this.pos, "-list");
        }
      },

      {
        name: "list_item",
        type: ContentType.ListItem,
        content: ContentType.Block,
        startChars: startListMarker,
        continue: (container) => {
          return (this.indent > container.extra.indent ||
            this.pos === this.starteol);
        },
        open: (spec) => {
          const m = this.find(pattListMarker);
          if (m === null) {
            return false;
          }
          const sp = m.startpos;
          const ep = m.endpos;
          let marker = this.subject.substring(sp, ep);
          let checkbox = null;

          const mtask = this.find(pattTaskListMarker);
          if (mtask !== null) {
            marker = this.subject.substring(mtask.startpos, mtask.startpos + 5);
            checkbox = this.subject.substring(mtask.startpos + 3, mtask.startpos + 4);
          }

          // some items have ambiguous style
          const styles = this.listStyles(marker);
          if (styles.length === 0) {
            return false;
          }
          const data = { styles: styles, indent: this.indent };
          // adding container will close others
          this.addContainer(new Container(spec, data));
          let annot = "+list_item";
          for (const style of styles) {
            annot = annot + "|" + style;
          }
          this.addMatch(sp, ep - 1, annot);
          this.pos = ep;

          if (checkbox) {
            if (checkbox === " ") {
              this.addMatch(sp + 2, sp + 4, "checkbox_unchecked");
            } else {
              this.addMatch(sp + 2, sp + 4, "checkbox_checked");
            }
            this.pos = sp + 5;
          }
          return true;
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos-1, this.pos-1, "-list_item");
        }
      },


      {
        name: "table",
        type: ContentType.Block,
        content: ContentType.Cells,
        startChars: startTableRow,
        continue: (container) => {
          const m = this.find(pattTableRow);
          if (m) {
            const rawrow = m.captures[0];
            return this.parseTableRow(m.startpos, m.startpos + rawrow.length - 1);
          } else {
            return false;
          }
        },
        open: (spec) => {
          const m = this.find(pattTableRow);
          if (m) {
            this.addContainer(new Container(spec, { columns: 0 }));
            const rawrow = m.captures[0];
            this.addMatch(m.startpos, m.startpos, "+table");
            if (this.parseTableRow(m.startpos,
              m.startpos + rawrow.length - 1)) {
              return true;
            } else {
              this.matches.pop(); // remove "+table" match
              this.containers.pop();
              return false;
            }
          } else {
            return false;
          }
        },
        close: () => {
          this.containers.pop();
          this.addMatch(this.pos, this.pos, "-table");
        }
      },

      {
        name: "attributes",
        type: ContentType.Block,
        content: ContentType.Attributes,
        startChars: startAttributes,
        open: (spec) => {
          if (this.subject.codePointAt(this.pos) === 123) { // {
            const attributeParser = new AttributeParser(this.subject);
            const res = attributeParser.feed(this.pos, this.starteol);
            if (res.status === "fail") {
              return false;
            } else if (res.status === "done" &&
              find(this.subject, pattEndline, res.position + 1)
              === null) {
              return false;
            } else {
              const container = this.addContainer(new Container(spec,
                {
                  status: res.status,
                  indent: this.indent,
                  startpos: this.pos,
                  slices: []
                }));
              container.attributeParser = attributeParser;
              container.extra.slices =
                [{ startpos: this.pos, endpos: this.starteol }];
              this.pos = this.starteol;
              return true;
            }
          } else {
            return false;
          }
        },
        continue: (container) => {
          if (container.extra.status === "done") {
            return false;
          }
          if (container.attributeParser && this.indent > container.extra.indent) {
            container.extra.slices.push({
              startpos: this.pos,
              endpos: this.starteol
            });
            const res = container.attributeParser.feed(this.pos, this.endeol);
            container.extra.status = res.status;
            if (res.status !== "fail" ||
              !find(this.subject, pattEndline, res.position + 1)) {
              this.pos = this.starteol;
              return true;
            }
          }
          // if we get to here, we don't continue; either we
          // reached the end of indentation or we failed in
          // parsing attributes
          // attribute parsing failed; convert to para and continue with that
          this.addMatch(container.extra.startpos,
            container.extra.startpos, "+para");
          const attrContainer = this.containers.pop(); // remove attribute contain
          // add para container
          const para = this.addContainer(new Container(this.paraSpec, {}));
          // reparse the text we couldn't parse as a block attribute:
          if (!para.inlineParser || !attrContainer) {
            throw(new Error("Missing inlineParser or attrContainer"));
            return false;
          }
          para.inlineParser.attributeSlices = attrContainer.extra.slices;
          para.inlineParser.reparseAttributes();
          // A container such as a block quote has already consumed its prefix
          // on this line. Rewinding to the previous line's attribute end would
          // feed that prefix to the paragraph as literal text.
          this.pos = Math.max(this.pos, para.inlineParser.lastpos + 1);
          // A blank line ends the rejected attribute's paragraph here.
          // Continuing this container would absorb the blank and join the
          // following text into the same paragraph.
          return this.pos !== this.starteol;
        },
        close: () => {
          const container = this.containers.pop();
          if (!container) return;
          if (container.extra.status === "continue") {
            // attribute parsing failed; convert to para
            this.addMatch(container.extra.startpos,
              container.extra.startpos, "+para");
            // add para container
            const para = this.addContainer(new Container(this.paraSpec, {}), true);
            if (!para || !para.inlineParser) {
              throw(new Error("Could not add paragraph"));
            }
            // reparse the text we couldn't parse as a block attribute:
            para.inlineParser.attributeSlices = container.extra.slices;
            para.inlineParser.reparseAttributes();
            para.close();
          } else {
            this.addMatch(container.extra.startpos, container.extra.startpos,
              "+block_attributes");
            if (container.attributeParser) { // should always be true
              const attrMatches = container.attributeParser.matches;
              for (const match of attrMatches) {
                this.matches.push(match);
              }
            }
            this.addMatch(this.pos, this.pos, "-block_attributes");
          }
        }
      },

      {
        name: "fenced_div",
        type: ContentType.Block,
        content: ContentType.Block,
        startChars: startDivFence,
        continue: (container) => {
          const tip = this.tip();
          if (tip && tip.name === "code_block") {
            return true; // see #109
          }
          const m = this.find(pattDivFence);
          if (m && container.extra.colons) {
            const colons = m.captures[0];
            if (colons.length >= container.extra.colons) {
              container.extra.endFenceStartpos = m.startpos;
              container.extra.endFenceEndpos = m.startpos + colons.length - 1;
              this.pos = this.starteol; // before newline (CRLF-safe, see #113)
              return false;
            }
          }
          return true;
        },
        open: (spec) => {
          const m = this.find(pattDivFenceStart);
          if (!m) {
            return false;
          }
          const colons = m.captures[0];
          const m2 = find(this.subject, pattDivFenceEnd, m.endpos + 1);
          if (!m2) {
            return false;
          }
          const clsp = m2.startpos;
          const lang = m2.captures[0];
          this.addContainer(new Container(spec, { colons: colons.length }));
          this.addMatch(m.startpos, m.endpos, "+div");
          if (lang.length > 0) {
            this.addMatch(clsp, clsp + lang.length - 1, "class");
          }
          this.pos = m2.endpos + 1;
          this.finishedLine = true;
          return true;
        },
        close: () => {
          const container = this.containers.pop();
          if (!container) return;
          const sp = container.extra.endFenceStartpos || this.pos;
          const ep = container.extra.endFenceEndpos || this.pos;
          // check to make sure the match is in order
          this.addMatch(sp, ep, "-div");
          if (sp === ep) {
            this.warn(new Warning("Unclosed div", this.pos));
          }
        }
      },

      {
        name: "code_block",
        type: ContentType.Block,
        content: ContentType.Text,
        startChars: startCodeFence,
        continue: (container) => {
          // the closing fence starts with the opening fence's character,
          // so most lines of code can be passed without running the pattern
          if (this.subject.charCodeAt(this.pos) !== container.extra.fenceChar) {
            return true;
          }
          const m = this.find(container.extra.closePattern);
          if (m) {
            container.extra.endFenceStartpos = m.startpos;
            container.extra.endFenceEndpos = m.startpos + m.captures[0].length - 1;
            this.pos = m.endpos; // before newline
            this.finishedLine = true;
            return false;
          } else {
            return true;
          }
        },
        open: (spec) => {
          const m = this.find(pattCodeFence);
          if (m) {
            const [border, ws, lang] = m.captures;
            const isRaw = lang.charAt(0) === "=" && true || false;
            const closePattern = closePatternFor(border);
            const cont = this.addContainer(new Container(spec,
                                            { closePattern: closePattern,
                                              fenceChar: border.charCodeAt(0) }));
            cont.indent = this.indent;
             this.addMatch(m.startpos, m.startpos + border.length - 1,
              "+code_block");
            if (lang.length > 0) {
              const langstart = m.startpos + border.length + ws.length;
              if (isRaw) {
                this.addMatch(langstart, langstart + lang.length - 1,
                  "raw_format");
              } else {
                this.addMatch(langstart, langstart + lang.length - 1,
                  "code_language");
              }
            }
            this.pos = m.endpos;  // before newline;
            this.finishedLine = true;
            return true;
          } else {
            return false;
          }
        },
        close: () => {
          const container = this.containers.pop();
          if (!container) return;
          const sp = container.extra.endFenceStartpos || this.pos;
          const ep = container.extra.endFenceEndpos || this.pos;
          this.addMatch(sp, ep, "-code_block");
          if (sp === ep) {
            this.warn(new Warning("Unclosed code block", this.pos));
          }
        }
      }
    ];
  }

  find(patt: RegExp): null | { startpos: number, endpos: number, captures: string[] } {
    return find(this.subject, patt, this.pos);
  }

  // getListStyles, remembered: callers only read the array, never modify it
  listStyles(marker: string): string[] {
    let styles = this.listStylesCache.get(marker);
    if (styles === undefined) {
      styles = getListStyles(marker);
      this.listStylesCache.set(marker, styles);
    }
    return styles;
  }

  tip(): Container | null {
    if (this.containers.length >= 1) {
      return this.containers[this.containers.length - 1];
    } else {
      return null;
    }
  }

  addMatch(startpos: number, endpos: number, annot: string): void {
    this.matches.push({
      startpos: Math.min(startpos, this.maxoffset),
      endpos: Math.min(endpos, this.maxoffset),
      annot: annot
    });
  }

  getInlineMatches(): void {
    const ilparser = this.tip()?.inlineParser;
    if (ilparser) {
      let last;
      for (const match of ilparser.getMatches()) {
        if (last && last.annot === "str" && match.annot === "str" &&
            match.startpos === last.endpos + 1) {
          // just extend last str:
          this.matches[this.matches.length - 1].endpos = match.endpos;
        } else {
          this.matches.push(match);
        }
        last = match;
      }
    }
  }

  closeUnmatchedContainers(): void {
    const lastMatched = this.lastMatchedContainer;
    // close unmatched containers
    let tip = this.tip();
    while (tip &&
      this.containers.length - 1 > lastMatched) {
      tip.close();
      tip = this.tip();
    }
  }

  addContainer(container: Container, skipCloseUnmatched ?: boolean): Container {
    if (!skipCloseUnmatched) {
      this.closeUnmatchedContainers();
    }
    // close containers that can't contain this one:
    let tip = this.tip();
    while (tip && tip.content !== container.type) {
      tip.close();
      tip = this.tip();
    }
    if (container.content === ContentType.Inline) {
      container.inlineParser =
        new InlineParser(this.subject, {warn: this.warn});
    }
    this.containers.push(container);
    return container;
  }

  // move parser position to first nonspace, adjusting indent
  skipSpace(): void {
    const subject = this.subject;
    let newpos = this.pos;
    while (isSpaceOrTab(subject.codePointAt(newpos))) newpos++;
    this.indent = newpos - this.startline;
    this.pos = newpos;
  }

  // set this.starteol, this.endeol
  getEol(): void {
    const subject = this.subject;
    const pos = this.pos;
    // The constructor guarantees a trailing newline, so there is always a
    // line ending at or after pos.  A lone CR ends a line too, so finding
    // the end of a line means finding the first of two characters -- but
    // scanning for one is much faster, and unless the subject holds a CR
    // outside a CRLF (checked once, in the constructor) the only CR that
    // can end this line is the one just before its LF.
    if (this.hasLoneCR) {
      // test rather than exec, which would build a result array: the
      // pattern matches a single character, just before lastIndex
      reEol.lastIndex = pos;
      reEol.test(subject);
      const i = reEol.lastIndex - 1;
      this.starteol = i;
      if (subject.charCodeAt(i) === 13 && subject.charCodeAt(i + 1) === 10) {
        this.endeol = i + 1;
      } else {
        this.endeol = i;
      }
    } else {
      const i = subject.indexOf("\n", pos);
      this.starteol = (i > pos && subject.charCodeAt(i - 1) === 13) ? i - 1 : i;
      this.endeol = i;
    }
  }

  parseTableCell(): null | {
    startpos: number,
    endpos: number,
    matches: Event[]
  } {
    const inlineParser = new InlineParser(this.subject, {warn: this.warn});
    let cellComplete = false;
    const sp = this.pos - 1; // we start on char after |
    let ep = sp; // for now
    this.skipSpace();
    while (!cellComplete) {
      const m = this.find(pattNextBarOrTicks);
      if (m === null) {
        cellComplete = false;
        break;
      } else { // we matched a | or `+
        const nextbar = m.endpos;
        if (this.subject.charAt(nextbar) === "`" ||
            inlineParser.inVerbatim()) {
          inlineParser.feed(this.pos, nextbar);
        } else if (this.subject.charAt(nextbar - 1) === "\\") {  // escaped |
          inlineParser.feed(this.pos, nextbar);
        } else {
          inlineParser.feed(this.pos, nextbar - 1);
          ep = nextbar;
          cellComplete = true;
        }
        this.pos = nextbar + 1;
      }
    }
    if (cellComplete) {
      const cellMatches = inlineParser.getMatches();
      return { startpos: sp, endpos: ep, matches: cellMatches };
    } else {
      return null;
    }
  }

  // Parameters are start and end position
  parseTableRow(sp: number, ep: number): boolean {
    const origMatches = this.matches.length;   // so we can rewind
    const startpos = this.pos;
    this.addMatch(sp, sp, "+row");
    // skip | and any initial space in the cell:
    this.pos++;

    // check to see if we have a separator line
    const seps = [];
    let p = this.pos;
    let sepfound = false;
    while (!sepfound) {
      const m = find(this.subject, pattRowSep, p);
      if (m !== null) {
        const [left, right, trailing] = m.captures;
        let st = "separator_default";
        if (left.length > 0 && right.length > 0) {
          st = "separator_center";
        } else if (right.length > 0) {
          st = "separator_right";
        } else if (left.length > 0) {
          st = "separator_left";
        }
        seps.push({
          startpos: m.startpos, endpos: m.endpos - trailing.length,
          annot: st
        });
        p = m.endpos + 1;
        if (p === this.starteol) {
          sepfound = true;
          break;
        }
      } else {
        break;
      }
    }
    if (sepfound) {
      for (const match of seps) {
        this.addMatch(match.startpos, match.endpos, match.annot);
      }
      this.addMatch(this.starteol - 1, this.starteol - 1, "-row");
      this.pos = this.starteol;
      this.finishedLine = true;
      return true;
    }

    // if we get here, we're parsing a regular row
    while (this.pos <= ep) {
      const cell = this.parseTableCell();
      if (cell !== null) {
        // add matches for cell
        this.addMatch(cell.startpos, cell.startpos, "+cell");
        const cellMatches = cell.matches;
        cellMatches.forEach((match, i) => {
          const s = match.startpos;
          let e = match.endpos;
          if (i === cellMatches.length - 1 && match.annot === "str") {
            // strip trailing spaces and tabs
            while (e >= s && (this.subject.codePointAt(e) === 32 ||
                              this.subject.codePointAt(e) === 9)) {
              e = e - 1;
            }
          }
          this.addMatch(s, e, match.annot);
        });
        this.addMatch(cell.endpos, cell.endpos, "-cell");
      } else {
        // rewind, this is not a valid table row
        this.pos = startpos;
        while (this.matches.length > origMatches) {
          this.matches.pop();
        }
        return false;
      }
    }

    // if we get here, we've parsed a table row
    this.addMatch(this.pos, this.pos, "-row");
    this.pos = this.starteol;
    this.finishedLine = true;
    return true;
  }

  // Returns the next event, or null when there are none left.  parse
  // takes its events from here, sparing the result object the iterator
  // below wraps each one in.
  nextEvent(): Event | null {
    const specs = this.specs;
    const subjectlen = this.subject.length;
    const self = this;

    while (self.pos < subjectlen) {

      // return any accumulated matches
      if (self.matches.length > 0 && self.returned < self.matches.length) {
        self.returned = self.returned + 1;
        return self.matches[self.returned - 1];
      }

      // Every event collected so far has been handed over, so there is
      // no need to keep them.  The most recent one stays: closing a
      // paragraph or heading ends it just after the last match before
      // it, which can belong to an earlier line, and keeping that match
      // where it was leaves every other use of this array unaffected.
      if (self.matches.length >= drainThreshold &&
          self.returned === self.matches.length) {
        self.matches[0] = self.matches[self.matches.length - 1];
        self.matches.length = 1;
        self.returned = 1;
      }

      self.indent = 0;
      self.startline = self.pos;
      self.finishedLine = false;
      self.getEol();

      // check open containers for continuation
      self.lastMatchedContainer = -1;
      let idx = 0;
      while (idx < self.containers.length) {
        const container = self.containers[idx];
        // skip any indentation
        self.skipSpace()
        if (container.continue(container)) {
          self.lastMatchedContainer = idx;
        } else {
          break;
        }
        idx = idx + 1;
      }

      // if we hit a close fence, we can move to next line
      if (self.finishedLine) {
        while (self.containers.length > 0 &&
          self.lastMatchedContainer < self.containers.length - 1) {
          const tip = self.tip();
          if (tip) {
            tip.close();
          }
        }
      }

      if (!self.finishedLine) {
        // check for new containers
        self.skipSpace();
        let isBlank = (self.pos === self.starteol);
        let newStarts = false;
        // lastMatchedContainer is -1 when no container matched, and
        // reading index -1 is a slow property lookup, not an array read.
        let lastMatch = self.lastMatchedContainer >= 0
          ? self.containers[self.lastMatchedContainer]
          : undefined;
        let checkStarts = !isBlank &&
          (!lastMatch ||
            lastMatch.content === ContentType.Block ||
            lastMatch.content === ContentType.ListItem) &&
          !startsWithWord(self.subject, self.pos); // optimization
        while (checkStarts) {
          checkStarts = false;
          // Most lines open no container, so rather than run every
          // spec's pattern only to have it fail, let the character the
          // line begins with say which specs are worth trying at all.
          // skipSpace above has moved past the indent, and a spec that
          // opens moves on again, so this is read afresh on every pass.
          // Anything outside ASCII goes in the table's last slot, as
          // does the NaN charCodeAt gives past the end of the subject.
          const code = self.subject.charCodeAt(self.pos);
          const slot = code < 128 ? code : 128;
          for (const spec of specs) {
            if (spec.startChars[slot] !== 0 &&
                ((!lastMatch && spec.type === ContentType.Block) ||
                 (lastMatch && lastMatch.content === spec.type))) {
              if (spec.open(spec)) {
                const tip = self.tip();
                if (tip) {
                  self.lastMatchedContainer = self.containers.length - 1;
                  lastMatch = self.containers[self.lastMatchedContainer];
                  if (self.finishedLine) {
                    checkStarts = false;
                  } else {
                    self.skipSpace();
                    newStarts = true;
                    checkStarts = spec.content === ContentType.Block ||
                      spec.content === ContentType.ListItem;
                  }
                } else {
                  throw(new Error("No tip after opening container"));
                }
                break;
              }
            }
          }
        }

        if (!self.finishedLine) {
          // handle remaining content
          self.skipSpace();

          isBlank = (self.pos === self.starteol);
          let tip = self.tip();
          const isLazy = !isBlank &&
            !newStarts &&
            self.lastMatchedContainer < self.containers.length - 1 &&
            tip &&
            tip.content === ContentType.Inline;

          if (!isLazy) {
            self.closeUnmatchedContainers();
          }
          tip = self.tip();

          // add para by default if there's text
          if (!tip || tip.content === ContentType.Block) {
            if (isBlank) {
              if (!newStarts) {
                // need to track these for tight/loose lists
                self.addMatch(self.pos, self.endeol, "blankline");
              }
            } else {
              self.paraSpec.open(self.paraSpec);
              tip = self.tip();
              if (tip) {
                tip.inlineParser = new InlineParser(self.subject,
                                                    self.options);
              }
            }
          }

          if (tip && tip.content === ContentType.Text) {
            let startpos = self.pos;
            if (tip.indent !== null && self.indent > tip.indent) {
              // get back the leading spaces we gobbled
              startpos = startpos - (self.indent - tip.indent);
            }
            self.addMatch(startpos, self.endeol, "str");
          } else if (tip && tip.content === ContentType.Inline &&
            !isBlank && tip.inlineParser) {
            tip.inlineParser.feed(self.pos, self.endeol);
          }
        }
      }

      self.pos = (self.endeol || self.pos) + 1;

    }

    // close all remaining containers
    self.lastMatchedContainer = -1;
    self.closeUnmatchedContainers();
    // return any accumulated matches
    if (self.matches.length > 0 && self.returned < self.matches.length) {
      self.returned = self.returned + 1;
      return self.matches[self.returned - 1];
    }
    return null;
  }

  // Returns an iterator over events.  At each iteration, the iterator
  // returns three values: start byte position, end byte position,
  // and annotation.
  [Symbol.iterator](): EventIterator {
    this.returned = 0;
    const self = this;

    return {
      next() {
        const event = self.nextEvent();
        if (event === null) {
          return {
            value: { startpos: self.pos, endpos: self.pos, annot: "" },
            done: true
          };
        }
        return { value: event, done: false };
      }
    };
  }

}

const parseEvents = function(input : string, options : Options = {}) {
  return new EventParser(input, options);
}

export { parseEvents, EventParser, type Event }
