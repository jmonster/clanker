import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { readUserInputCustomAnswer } from "../../state/use-selected-thread-requests";
import { questionAttachmentDraftKey } from "../../state/question-attachments";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { QuestionAttachments } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  userInputDraftKey,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useAtom } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, plural, part } from "gt-react-native";
import { useRef } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";

import { ComposerSurface, useComposerChrome } from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "./useLiveThreadLinkLabels";
import { serverEnvironment } from "../../state/server";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";

/** Which of a request's questions is open, kept while its thread is off screen. */
const openQuestionAtom = Atom.family((_requestKey: string) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("mobile:open-question")),
);
const NEXT_QUESTION_DELAY_MS = 200;
const CHOICE_HEIGHT = Platform.OS === "android" ? 48 : 40;

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly maxHeight: DerivedValue<number>;
  /** Space the screen keeps below the card, which the card sinks through as it collapses. */
  readonly bottomInset: number;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onStopThread?: (() => void) | undefined;
  readonly cardProgress: SharedValue<number>;
  readonly cardCoverage: SharedValue<number>;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

/** The padding that centers a line on the controls beside it. */
function linePadding(lineHeight: number, controlHeight = 44) {
  return Math.max(4, (controlHeight - lineHeight) / 2);
}

/** The card's quiet controls: 36pt wide, so two fit beside the question. */
function CardIcon(props: { readonly name: AppSymbolName; readonly disabled?: boolean }) {
  return (
    <View
      className={cn(
        "h-[44px] w-[36px] items-center justify-center",
        props.disabled && "opacity-45",
      )}
    >
      <SymbolView
        name={props.name}
        size={14}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
        weight="semibold"
      />
    </View>
  );
}

/**
 * The composer, grown upward to hold the agent's question: its choices stand in the composer's own
 * columns, and its bottom row takes a written answer. A set of questions shows one at a time.
 */
export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const chrome = useComposerChrome();
  const { fontScale } = useWindowDimensions();
  const labelLineHeight = useScaledTextRole("label").lineHeight * fontScale;
  const bodyLineHeight = useScaledTextRole("body").lineHeight * fontScale;
  const { questions, requestId } = props.pendingUserInput;
  const count = questions.length;
  const [openIndex, setOpenIndex] = useAtom(
    openQuestionAtom(userInputDraftKey(props.environmentId, props.threadId, requestId)),
  );
  const index = Math.min(openIndex, count - 1);
  const question = questions[index];
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === requestId;
  const ownerKey =
    question && question.allowCustomAnswer !== false
      ? questionAttachmentDraftKey(props.environmentId, props.threadId, requestId, question.id)
      : null;
  const caret = useRef<{ key: string | null; start: number; end: number } | null>(null);
  const end = question ? (props.drafts[question.id]?.customAnswer?.length ?? 0) : 0;
  const voice = useVoiceInputController({
    ownerKey,
    label: question?.question ?? "",
    hidden: props.collapsed,
    disabled: !canRespond || isResponding || !props.canOperateThread,
    readDraftMessage: () =>
      question
        ? readUserInputCustomAnswer(props.environmentId, props.threadId, requestId, question)
        : null,
    selection: { start: end, end },
    readSelection: () => (caret.current?.key === ownerKey ? caret.current : { start: end, end }),
    onChangeDraftMessage: (text) => {
      if (question) props.onChangeCustomAnswer(requestId, question.id, text);
    },
    onChangeSelection: (selection) => {
      caret.current = { key: ownerKey, ...selection };
    },
  });
  const responseDisabled = !canRespond || isResponding || voice.blocksSubmission;
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );

  const { bottomInset, cardCoverage, cardProgress, maxHeight } = props;
  const barHeightRef = useRef(0);
  const cardHeightRef = useRef(0);
  const cardHeight = useSharedValue(0);
  const notifyCoverage = () => {
    // The card resizes with the keyboard every frame, so easing each sample would leave the
    // feed inset and floating controls trailing it.
    cardCoverage.set(Math.max(0, cardHeightRef.current - barHeightRef.current));
  };
  const handleBarLayout = (event: LayoutChangeEvent) => {
    barHeightRef.current = event.nativeEvent.layout.height;
    notifyCoverage();
  };
  const handleCardLayout = (event: LayoutChangeEvent) => {
    cardHeightRef.current = event.nativeEvent.layout.height;
    cardHeight.set(event.nativeEvent.layout.height);
    notifyCoverage();
  };
  const cardAnimatedStyle = useAnimatedStyle(() => {
    const progress = cardProgress.value;
    const travel = Platform.OS === "android" ? cardCoverage.value : cardHeight.value + bottomInset;
    return {
      maxHeight: maxHeight.value,
      opacity:
        Platform.OS === "android"
          ? Math.min(1, (progress * cardHeight.value) / Math.max(1, cardHeight.value - travel))
          : 1,
      transform: [{ translateY: (1 - progress) * travel }],
    };
  });
  // Android hit-tests inside the parent; its height is also the space the card takes below the feed.
  const androidBoundsStyle = useAnimatedStyle(() => ({
    paddingTop: cardCoverage.value * cardProgress.value,
  }));
  const overlayHeightStyle = useAnimatedStyle(() => ({ height: maxHeight.value + bottomInset }));
  const scrollHeight = useSharedValue(0);
  const scrollContentHeight = useSharedValue(0);
  const scrollEdgeStyle = useAnimatedStyle(() => ({
    opacity: scrollContentHeight.value > scrollHeight.value + 1 ? 1 : 0,
  }));

  const stopLabel = gt({ context: "verb, stops the thread" })`Stop`;
  const bar = (
    <View
      onLayout={handleBarLayout}
      className="min-h-[44px] flex-row items-center justify-center gap-2 android:min-h-[48px]"
    >
      {/* The expanded card is glass, so a bar left behind it would show through. */}
      {props.collapsed ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`${plural(
              { count },
              {
                one: part`Expand user input, ${{ count }} question`,
                other: part`Expand user input, ${{ count }} questions`,
              },
            )}`}
            onPress={props.onToggleCollapsed}
            className="min-h-[44px] shrink justify-center active:opacity-70"
          >
            <Chip
              glass
              colorScheme={colorScheme}
              label={gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`}
              trailingIcon="chevron.up"
            />
          </Pressable>
          {props.onStopThread ? (
            <ControlPill
              accessibilityLabel={stopLabel}
              iconNode={
                <SymbolView
                  name="stop.fill"
                  size={13}
                  tintColorClassName="accent-danger-foreground"
                />
              }
              variant="danger"
              className="bg-transparent"
              disabled={!props.canOperateThread}
              onPress={props.onStopThread}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
  if (question === undefined) return null;

  const draft = props.drafts[question.id];
  const isLast = index === count - 1;
  const canAdvance = buildPendingUserInputAnswers([question], props.drafts) !== null;
  // As in the composer, Stop holds Send's place until there is something to send. Past the first
  // question it would land under a second tap on Next.
  const started =
    index > 0 ||
    canAdvance ||
    Boolean(
      draft?.customAnswer?.trim() ||
      draft?.selectedOptionValues?.length ||
      draft?.attachmentCount ||
      draft?.attachmentsBlocked,
    );
  const showsStop =
    props.onStopThread !== undefined && !(canRespond && started) && !voice.blocksSubmission;
  const selectOption = (value: string) => {
    props.onSelectOption(requestId, question, value);
    // Attachments can keep an option from being taken, so those answers go on by Next.
    if (question.multiSelect || isLast || draft?.attachmentCount || draft?.attachmentsBlocked)
      return;
    setTimeout(
      () => setOpenIndex((current) => (current === index ? index + 1 : current)),
      NEXT_QUESTION_DELAY_MS,
    );
  };

  const header = question.header.trim();
  // "Question" is what providers send when they have no header.
  const showsHeader = header !== question.question.trim() && !/^Question( \d+)?$/.test(header);
  const caption = [
    ...(count > 1 ? [`${index + 1}/${count}`] : []),
    ...(showsHeader ? [header] : []),
  ].join(" · ");
  const takesCustomAnswer = question.allowCustomAnswer !== false;
  const captionsMultiSelect = question.multiSelect && takesCustomAnswer;
  const hasCaption = caption !== "" || captionsMultiSelect;

  const actions = (
    <>
      {index > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Previous`}
          disabled={responseDisabled}
          onPress={() => setOpenIndex(index - 1)}
          className="active:opacity-70"
        >
          <CardIcon name="chevron.left" disabled={responseDisabled} />
        </Pressable>
      ) : null}
      {showsStop ? (
        <ComposerActionButton
          size={chrome.controlSize}
          accessibilityLabel={stopLabel}
          icon="stop.fill"
          variant="danger"
          disabled={!props.canOperateThread}
          onPress={() => props.onStopThread?.()}
        />
      ) : isLast ? (
        <ComposerActionButton
          size={chrome.controlSize}
          accessibilityLabel={gt`Submit answers`}
          icon="arrow.up"
          variant="primary"
          disabled={!props.canOperateThread || responseDisabled || props.answers === null}
          onPress={() => void props.onSubmit()}
        />
      ) : (
        <ComposerActionButton
          size={chrome.controlSize}
          accessibilityLabel={gt`Next`}
          icon="arrow.right"
          variant="primary"
          disabled={!canAdvance || responseDisabled}
          onPress={() => setOpenIndex(index + 1)}
        />
      )}
    </>
  );
  const card = (
    <Animated.View
      onLayout={handleCardLayout}
      pointerEvents={props.collapsed ? "none" : "auto"}
      accessibilityElementsHidden={props.collapsed}
      importantForAccessibility={props.collapsed ? "no-hide-descendants" : "auto"}
      style={cardAnimatedStyle}
    >
      <ComposerSurface
        animateLayout={false}
        style={{
          borderRadius: chrome.borderRadius,
          borderCurve: "circular",
          overflow: "hidden",
          paddingVertical: chrome.paddingVertical,
          flexShrink: 1,
        }}
      >
        <ScrollView
          // A new question starts at the top.
          key={question.id}
          bounces={false}
          className="min-h-0"
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          showsVerticalScrollIndicator
          style={{ flexShrink: 1 }}
          onLayout={(event) => scrollHeight.set(event.nativeEvent.layout.height)}
          onContentSizeChange={(_width, height) => scrollContentHeight.set(height)}
        >
          <View className="flex-row items-start pr-[4px]">
            <View
              className="min-w-0 flex-1 pb-[4px] pl-[14px]"
              style={{ paddingTop: linePadding(hasCaption ? labelLineHeight : bodyLineHeight) }}
            >
              {hasCaption ? (
                <Text
                  textRole="label"
                  className="pb-[2px] font-t3-medium text-foreground-muted"
                  style={proseDirectionStyle(caption, setDirection)}
                >
                  {caption}
                  {captionsMultiSelect ? (
                    <>
                      {caption === "" ? null : " · "}
                      <T>Select all that apply</T>
                    </>
                  ) : null}
                </Text>
              ) : null}
              <QuestionText
                markdown={question.question}
                environmentId={props.environmentId}
                threadId={props.threadId}
                workspaceRoot={props.workspaceRoot}
                setDirection={setDirection}
                preserveSoftBreaks
              />
              {!canRespond ? (
                <Text textRole="footnote" className="pt-1 text-foreground-muted">
                  <T>
                    The provider process for this request is no longer available. Interrupt or
                    restart the run to continue.
                  </T>
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Collapse user input`}
              onPress={props.onToggleCollapsed}
              className="active:opacity-70"
            >
              <CardIcon name="chevron.down" />
            </Pressable>
            {props.pendingUserInput.dismissible ? (
              // The menu says what the cross does before it discards the question.
              <Menu
                accessible
                accessibilityLabel={gt`Dismiss without answering`}
                accessibilityRole="button"
                actions={[
                  {
                    id: "dismiss",
                    title: gt`Dismiss without answering`,
                    attributes: { destructive: true, disabled: isResponding },
                  },
                ]}
                onPressAction={() => void props.onDismiss()}
              >
                <CardIcon name="xmark" disabled={isResponding} />
              </Menu>
            ) : null}
          </View>
          {question.options.map((option) => {
            const optionValue = option.value ?? option.label.trim();
            const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
            const description =
              option.description !== option.label ? option.description : undefined;
            return (
              <View key={optionValue}>
                <Pressable
                  accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                  accessibilityState={{ checked: selected, disabled: responseDisabled }}
                  disabled={responseDisabled}
                  className={cn(
                    "flex-row items-start active:bg-foreground/8",
                    responseDisabled && "opacity-45",
                  )}
                  onPress={() => selectOption(optionValue)}
                >
                  <View
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="w-[44px] items-center justify-center"
                    style={{ height: CHOICE_HEIGHT }}
                  >
                    <SymbolView
                      name={
                        !selected
                          ? "circle"
                          : question.multiSelect
                            ? "checkmark.circle.fill"
                            : "circle.inset.filled"
                      }
                      size={20}
                      tintColorClassName={selected ? "accent-primary-text" : "accent-icon-subtle"}
                      type="monochrome"
                    />
                  </View>
                  <View
                    className="min-w-0 flex-1 gap-0.5 pr-[14px] pl-[4px]"
                    style={{ paddingVertical: linePadding(bodyLineHeight, CHOICE_HEIGHT) }}
                  >
                    <Text textRole="body" style={proseDirectionStyle(option.label, setDirection)}>
                      {option.label}
                    </Text>
                    {description ? (
                      <Text
                        textRole="footnote"
                        className="text-foreground-secondary"
                        style={proseDirectionStyle(description, setDirection)}
                      >
                        {description}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
                {option.preview ? (
                  <View className="pr-[14px] pb-3 pl-[48px]">
                    <QuestionText
                      markdown={option.preview}
                      environmentId={props.environmentId}
                      threadId={props.threadId}
                      workspaceRoot={props.workspaceRoot}
                      setDirection={setDirection}
                      preserveSoftBreaks
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
        <Animated.View
          pointerEvents="none"
          className="bg-foreground/15"
          style={[
            { height: StyleSheet.hairlineWidth, marginTop: -StyleSheet.hairlineWidth },
            scrollEdgeStyle,
          ]}
        />
        {takesCustomAnswer ? (
          <QuestionAttachments
            key={`${requestId}:${question.id}`}
            requestId={requestId}
            question={question}
            questions={questions}
            disabled={responseDisabled}
            voice={voice}
            canOperateThread={props.canOperateThread}
            onSelectionChange={(selection) => {
              caret.current = { key: ownerKey, ...selection };
            }}
            value={draft?.customAnswer ?? ""}
            onChangeText={(value) => props.onChangeCustomAnswer(requestId, question.id, value)}
            onInputFocusChange={props.onInputFocusChange}
          >
            {actions}
          </QuestionAttachments>
        ) : (
          <View className="min-h-[44px] flex-row items-center">
            <Text numberOfLines={1} className="min-w-0 flex-1 pl-[48px] text-base text-placeholder">
              {question.multiSelect ? <T>Select all that apply</T> : gt`Choose an option`}
            </Text>
            {actions}
          </View>
        )}
        {!props.canOperateThread ? (
          <Text className="px-[14px] pb-2 text-xs text-foreground-tertiary">
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
      </ComposerSurface>
    </Animated.View>
  );
  return (
    <Animated.View
      className="relative"
      style={Platform.OS === "android" ? androidBoundsStyle : undefined}
      onLayout={props.onLayout}
    >
      {bar}
      {/* Reaches past the card to the screen's edges, so it clips the card there and not its shadow. */}
      <Animated.View
        pointerEvents={props.collapsed ? "none" : "box-none"}
        className="absolute -inset-x-[12px] justify-end overflow-hidden px-[12px]"
        style={[{ bottom: -bottomInset, paddingBottom: bottomInset }, overlayHeightStyle]}
      >
        {card}
      </Animated.View>
    </Animated.View>
  );
}
