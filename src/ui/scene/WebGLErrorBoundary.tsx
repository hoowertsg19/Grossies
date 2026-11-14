import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  readonly onFallback: (reason: string) => void;
  readonly children: ReactNode;
}

interface State {
  readonly hasError: boolean;
  readonly message: string;
}

export class WebGLErrorBoundary extends Component<Props, State> {
  override state: State = {
    hasError: false,
    message: ""
  };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || "Error al inicializar WebGL 3D"
    };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onFallback(error.message || "Contexto WebGL no disponible");
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="hq-fallback-notice" role="status">
          <strong>Modo 2D Accesible Activo:</strong> {this.state.message}
        </div>
      );
    }
    return this.props.children;
  }
}
