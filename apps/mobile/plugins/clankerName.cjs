const { clankerName } = require("../../../packages/shared/src/clankerName.ts");

/** The last Babel plugin. GT's has hashed each message by then, so translations still match. */
module.exports = () => ({
  visitor: {
    Program: {
      exit(program, { filename = "" }) {
        // The usage widget has little room, so T3 Code writes only "T3" there.
        const rename = /[/\\]widgets[/\\]/.test(filename)
          ? (text) => clankerName(text).replace(/\bT3\b/g, "Clanker")
          : clankerName;
        const renameValue = ({ node }) => {
          const value = rename(node.value);
          if (value === node.value) return;
          node.value = value;
          delete node.extra;
        };
        program.traverse({
          StringLiteral: renameValue,
          JSXText: renameValue,
          TemplateElement({ node: { value } }) {
            value.raw = rename(value.raw);
            if (value.cooked != null) value.cooked = rename(value.cooked);
          },
        });
      },
    },
  },
});
