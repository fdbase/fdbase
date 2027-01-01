/**
 * ProviderCloneDeleteDialogs — Extracted Clone & Delete confirmation dialogs
 * for `ProvidersSettingsPane` so production files stay cleanly under the 600-line cap.
 */
import { type JSX, Text, View } from "nsh";
import { type MessageKey, t } from "../../lib/i18n";
import type { ModelRoleKind, ProviderSummary } from "../../lib/types";
import { G2, ToneButton, ToneDialog, ToneInput } from "../../ui";

export interface ProviderCloneDeleteDialogsProps {
  cloneTarget: () => ProviderSummary | null;
  cloneName: () => string;
  cloning: () => boolean;
  onChangeCloneName: (name: string) => void;
  onCloseClone: () => void;
  onConfirmClone: () => void;
  deleteTarget: () => ProviderSummary | null;
  deleting: () => boolean;
  referencedRolesForProvider: (providerId: string) => ModelRoleKind[];
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
}

export function ProviderCloneDeleteDialogs(
  props: ProviderCloneDeleteDialogsProps,
): JSX.Element {
  return (
    <>
      <ToneDialog
        open={Boolean(props.cloneTarget())}
        title={t("settings.providers.cloneTitle")}
        description={t("settings.providers.cloneDesc", { name: props.cloneTarget()?.name ?? "" })}
        testID="provider-clone-dialog"
        onClose={props.onCloseClone}
        footer={
          <>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("common.cancel")}
              onPress={props.onCloseClone}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.providers.clone")}
              busy={props.cloning()}
              testID="provider-clone-confirm-btn"
              onPress={props.onConfirmClone}
            />
          </>
        }
      >
        <ToneInput
          label={t("settings.providers.nameLabel")}
          value={props.cloneName()}
          testID="provider-clone-name-input"
          onChange={props.onChangeCloneName}
        />
      </ToneDialog>

      <ToneDialog
        open={Boolean(props.deleteTarget())}
        role="alertdialog"
        title={t("settings.providers.deleteTitle")}
        description={t("settings.providers.deleteDesc", {
          name: props.deleteTarget()?.name ?? "",
        })}
        testID="provider-delete-dialog"
        onClose={props.onCloseDelete}
        footer={
          <>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("common.cancel")}
              onPress={props.onCloseDelete}
            />
            <ToneButton
              variant="danger"
              size="sm"
              label={t("settings.providers.confirmDelete")}
              busy={props.deleting()}
              testID="provider-delete-confirm-btn"
              onPress={props.onConfirmDelete}
            />
          </>
        }
      >
        <If
          when={Boolean(
            props.deleteTarget() &&
              props.referencedRolesForProvider(props.deleteTarget()!.id).length > 0,
          )}
        >
          <View style={G2} class="rounded-[10px] bg-warning/15 px-3 py-2">
            <Text class="text-xs text-attention">
              {`${t("settings.modelRoles.title")}: ${props
                .referencedRolesForProvider(props.deleteTarget()?.id ?? "")
                .map((r) => t(`settings.modelRoles.role.${r}` as MessageKey))
                .join(", ")}`}
            </Text>
          </View>
        </If>
      </ToneDialog>
    </>
  );
}
