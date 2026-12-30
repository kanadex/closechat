import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
export function PluginRoot(props: { children?: ReactNode }): JSX.Element;
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> { icon?: ReactNode; appearance?: 'secondary'|'primary'|'subtle' }
export function Button(props: ButtonProps): JSX.Element;
export function Group(props: { title: ReactNode; rows?: boolean; children?: ReactNode }): JSX.Element;
export function Panel(props: { children?: ReactNode }): JSX.Element;
export function Row(props: { title: ReactNode; stack?: boolean; hint?: ReactNode; children?: ReactNode }): JSX.Element;
export interface MenuItemSpec { id: string; label: string; checked?: boolean; disabled?: boolean; onSelect: () => void }
export function MenuRow(props: { title: ReactNode; hint?: ReactNode; items: readonly MenuItemSpec[]; disabled?: boolean }): JSX.Element;
export function ActionRow(props: { title: ReactNode; hint?: ReactNode; disabled?: boolean; onClick: () => void }): JSX.Element;
export function Confirm(props: { open: boolean; title: ReactNode; children?: ReactNode; confirmLabel?: string; busy?: boolean; onConfirm: () => void; onCancel: () => void }): JSX.Element;
export function Hint(props: { children?: ReactNode }): JSX.Element;
export function Actions(props: { children?: ReactNode }): JSX.Element;
export function Field(props: { error?: string; label?: ReactNode; hint?: ReactNode; children?: ReactNode }): JSX.Element;
export function Password(props: InputHTMLAttributes<HTMLInputElement>): JSX.Element;
export function Choice(props: { label: string; value: string; options: readonly SelectOption[]; onChange: (value: string) => void; disabled?: boolean }): JSX.Element;
export function Input(props: InputHTMLAttributes<HTMLInputElement>): JSX.Element;
export function Switch(props: InputHTMLAttributes<HTMLInputElement>): JSX.Element;
export interface SelectOption { value: string; label: string }
export function Select(props: { label?: ReactNode; value: string; options: readonly SelectOption[]; onChange: (value: string) => void; disabled?: boolean }): JSX.Element;
export function Code(props: { children?: ReactNode }): JSX.Element;
