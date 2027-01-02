import type { ColorValue } from "react-native";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedSvg = withUniwind(Svg);
const LAMP = "#29c574";

/** The robot of the app icon in ink, so that it stands on any background. */
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <ThemedSvg
      width={props.height}
      height={props.height}
      viewBox="8 4 112 112"
      fill="none"
      stroke="currentColor"
      strokeWidth={8}
      strokeLinecap="round"
      strokeLinejoin="round"
      color={props.color}
      colorClassName={props.colorClassName}
      accessible={false}
    >
      <Path d="M64 27v11M25 60H14v22h11M103 60h11v22h-11m-58-24 13 12-13 12" />
      <Rect x={25} y={38} width={78} height={66} rx={17} />
      <Circle cx={64} cy={18} r={8.5} fill={LAMP} />
      <Path d="M68 83h15" stroke={LAMP} />
    </ThemedSvg>
  );
}
